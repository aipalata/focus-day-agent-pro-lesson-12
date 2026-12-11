import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { seed, suggestedDate, fingerprint, validatePlan, changes, id } from './core.mjs';

export class Store {
  constructor(path = resolve(process.env.DATA_DIR || 'data', 'focus.sqlite')) {
    if(path!==':memory:') mkdirSync(dirname(path),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS app (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
    if(!this.db.prepare('SELECT id FROM app WHERE id=1').get()) {
      const date=suggestedDate();
      this.db.prepare('INSERT INTO app(id,body) VALUES(1,?)').run(JSON.stringify({version:1,days:{[date]:seed(date)},runs:[],proposals:[],schedules:[],maxSteps:10}));
    }
  }
  importSnapshot(snapshot) {this.db.prepare('UPDATE app SET body=? WHERE id=1').run(JSON.stringify(snapshot));}
  read() { return JSON.parse(this.db.prepare('SELECT body FROM app WHERE id=1').get().body); }
  mutate(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const s=this.read(), result=fn(s);this.db.prepare('UPDATE app SET body=? WHERE id=1').run(JSON.stringify(s));this.db.exec('COMMIT');return result;}
    catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  ensureDay(date) {return this.mutate(s=>s.days[date]??=( {date,start:'09:00',end:'18:00',tasks:[],events:[]} ));}
  day(date) {return structuredClone(this.read().days[date]);}
  activity(date,text,kind='activity') {
    return this.mutate(s=>{const entry={id:id(),date,role:'assistant',kind,text,at:new Date().toISOString()};s.activities??=[];s.activities.push(entry);return entry;});
  }
  addLabTask(date,scenario) {
    const definitions={urgent:{title:'Срочный расчёт',deadline:'13:00'},overload:{title:'Правки заказчика',deadline:'18:00'}};
    const definition=definitions[scenario];
    if(!definition)throw new Error('Неизвестный учебный сценарий.');
    return this.mutate(s=>{
      const day=s.days[date],existing=day.tasks.find(t=>t.title===definition.title);
      if(existing)return {ok:true,added:false,task:existing,message:`«${definition.title}» уже есть в списке задач. Повторно она не добавлена. Нажмите «Проверить задачи агентом», чтобы получить предложение.`};
      if(day.tasks.length>=12)throw new Error('Учебный режим поддерживает до 12 задач на день.');
      const task={id:id(),title:definition.title,deadline:definition.deadline,duration:60,priority:'high'};
      day.tasks.push(task);
      const message=`Добавлена задача «${task.title}»: 60 минут, высокий приоритет, срок до ${task.deadline}. Календарь пока не менялся. Следующий шаг — проверить задачи агентом и затем подтвердить его предложение.`;
      s.activities??=[];s.activities.push({id:id(),date,role:'assistant',kind:'activity',text:message,at:new Date().toISOString()});
      return {ok:true,added:true,task,message};
    });
  }
  conversation(date, {excludeRunId}={}) {
    const s=this.read();
    const confirmed=s.proposals.filter(p=>p.date===date&&p.status==='applied').at(-1);
    // Older databases already contain the complete turns in runs and tool logs.
    // Start from the last confirmed plan instead of replaying every lab test.
    const origin=confirmed&&s.runs.find(r=>r.id===confirmed.runId);
    const startedAt=s.conversationStarts?.[date]||origin?.startedAt;
    if(!startedAt) return {active:false,messages:[]};
    const messages=[];
    const runs=s.runs.filter(r=>r.date===date&&r.trigger==='manual'&&r.id!==excludeRunId&&r.startedAt>=startedAt).slice(-10);
    for(const r of runs) {
      messages.push({id:`${r.id}:user`,runId:r.id,role:'user',text:r.goal,at:r.startedAt});
      if(r.status==='running') continue;
      const answer=r.log.filter(e=>e.type==='message').at(-1)?.message;
      if(answer) messages.push({id:`${r.id}:answer`,runId:r.id,role:'assistant',text:answer,at:r.finishedAt||r.startedAt});
      if(['saved','rejected','error','limit'].includes(r.status)||!answer) {const decision=s.proposals.find(p=>p.runId===r.id);messages.push({id:`${r.id}:result`,runId:r.id,role:'assistant',kind:r.status,text:r.message,at:decision?.appliedAt||decision?.rejectedAt||r.finishedAt||r.startedAt});}
    }
    messages.push(...(s.activities||[]).filter(a=>a.date===date&&a.at>=startedAt).slice(-20));
    messages.sort((a,b)=>a.at.localeCompare(b.at));
    return {active:true,startedAt,messages};
  }
  log(runId,entry) {this.mutate(s=>{const r=s.runs.find(r=>r.id===runId);r.log.push({at:new Date().toISOString(),...entry});});}
  updateRun(runId, patch) {return this.mutate(s=>Object.assign(s.runs.find(r=>r.id===runId),patch));}
  prepare(date,runId,plan,sourceHash) {
    return this.mutate(s=>{
      const day=s.days[date];
      if(fingerprint(day)!==sourceHash) throw new Error('Данные изменились во время анализа. Прочитайте задачи и календарь заново.');
      const validation=validatePlan(day,plan);
      if(!validation.ok) return {ok:false,...validation};
      for(const p of s.proposals) if(p.date===date&&p.status==='pending') p.status='superseded';
      const proposal={id:id(),date,runId,plan,sourceHash,fixedEvents:day.events.filter(e=>e.kind==='fixed'),status:'pending',createdAt:new Date().toISOString(),validation,changes:changes(day,plan)};
      s.proposals.push(proposal);
      return {ok:true,proposalId:proposal.id,changes:proposal.changes,unplaced:plan.unplaced,message:'Предложение подготовлено. Календарь не изменён. Требуется подтверждение пользователя.'};
    });
  }
  apply(proposalId, {authorized=false}={}) {
    if(!authorized) return {ok:false,error:'Только пользователь может разрешить запись кнопкой «Подтвердить». Агент не имеет разрешения.'};
    return this.mutate(s=>{
      const p=s.proposals.find(p=>p.id===proposalId);
      if(!p) throw new Error('Предложение не найдено.');
      if(p.status==='applied') return {ok:true,idempotent:true,date:p.date,message:'Этот план уже сохранён. Дубли не созданы.'};
      if(p.status!=='pending') throw new Error('Предложение уже закрыто. Запустите новый анализ.');
      const day=s.days[p.date];
      if(fingerprint(day)!==p.sourceHash) {p.status='stale';return {ok:false,stale:true,error:'Задачи или события изменились. Нужно заново запустить агента и проверить план.'};}
      const v=validatePlan(day,p.plan);
      if(!v.ok) throw new Error(v.errors.join(' '));
      const fixed=day.events.filter(e=>e.kind==='fixed');
      day.events=[...fixed,...p.plan.placements.map(x=>({id:`task:${x.taskId}`,taskId:x.taskId,title:day.tasks.find(t=>t.id===x.taskId).title,start:x.start,end:x.end,kind:'task'}))];
      p.status='applied';p.appliedAt=new Date().toISOString();p.appliedHash=fingerprint(day);
      s.conversationStarts??={};
      s.conversationStarts[p.date]??=s.runs.find(r=>r.id===p.runId)?.startedAt||p.createdAt;
      return {ok:true,idempotent:false,date:p.date};
    });
  }
  verify(proposalId) {
    const s=this.read(),p=s.proposals.find(p=>p.id===proposalId),day=s.days[p.date];
    const persisted=day.events.filter(e=>e.kind==='task');
    const actual=persisted.map(e=>({taskId:e.taskId,start:e.start,end:e.end})).sort((a,b)=>a.taskId.localeCompare(b.taskId));
    const wanted=p.plan.placements.map(e=>({taskId:e.taskId,start:e.start,end:e.end})).sort((a,b)=>a.taskId.localeCompare(b.taskId));
    const ok=JSON.stringify(actual)===JSON.stringify(wanted)&&JSON.stringify(day.events.filter(e=>e.kind==='fixed'))===JSON.stringify(p.fixedEvents)&&validatePlan(day,p.plan).ok;
    this.mutate(s=>{s.proposals.find(x=>x.id===proposalId).verification={ok,at:new Date().toISOString(),eventCount:persisted.length,checks:['Календарь повторно прочитан из SQLite','Интервалы совпадают с подтверждённым планом','Дубли и пересечения отсутствуют']};});
    return {ok,verified:ok,message:ok?'План сохранён и проверен повторным чтением календаря.':'Запись не прошла повторную проверку.'};
  }
  recover() {
    this.mutate(s=>{
      for(const r of s.runs) if(r.status==='running') Object.assign(r,{status:'error',finishedAt:new Date().toISOString(),message:'Сервер был остановлен во время запуска. Промежуточный журнал сохранён. Запустите анализ снова.'});
      for(const j of s.schedules) if(j.status==='running') {j.status='error';j.message='Запуск прерван перезапуском сервера.';}
    });
  }
  close(){this.db.close();}
}
