import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { seed, solve, validatePlan, fingerprint, taskInput, changes } from '../src/core.mjs';
import { Agent, tickSchedules } from '../src/agent.mjs';
import { createApp, ANNOTATION_STYLE_HASH } from '../src/server.mjs';

const DATE='2026-12-14';
test('отпечаток данных не зависит от порядка полей JSON, но замечает реальные изменения',()=>{
  const day=seed(DATE);
  const reorder=value=>Array.isArray(value)?value.map(reorder):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).reverse().map(k=>[k,reorder(value[k])])):value;
  const restored=reorder(day);
  assert.equal(fingerprint(restored),fingerprint(day));
  restored.tasks[0].duration+=30;
  assert.notEqual(fingerprint(restored),fingerprint(day));
});
function fixture(){const store=new Store(':memory:');store.mutate(s=>s.days[DATE]=seed(DATE));return store;}
function planOf(day){const {placements,unplaced,summary,alternatives}=solve(day);return {placements,unplaced,summary,alternatives};}
function proposal(store){const day=store.day(DATE);return store.prepare(DATE,'test',planOf(day),fingerprint(day));}
function scriptedModel(day,{invalidFirst=false}={}){
  let step=0;
  return async request=>{
    assert.equal(request.model,'gpt-6-luna');assert.equal(request.reasoning.effort,'xhigh');
    for(const name of ['check_plan','prepare_plan'])assert.deepEqual(request.tools.find(t=>t.name===name).parameters.properties.placements.items.properties.taskId.enum,day.tasks.map(t=>t.id));
    const call=(name,args={})=>({type:'function_call',name,arguments:JSON.stringify(args),call_id:`${step}-${name}`});
    let output;
    if(step===0)output=[call('get_tasks'),call('read_calendar')];
    else if(step===1)output=[call('check_plan',invalidFirst?{...planOf(day),placements:planOf(day).placements.map((p,i)=>i===0?{...p,end:p.start}:p)}:planOf(day))];
    else if(step===2&&invalidFirst)output=[call('check_plan',planOf(day))];
    else if(step===(invalidFirst?3:2))output=[call('prepare_plan',planOf(day))];
    else output=[{type:'message',role:'assistant',content:[{type:'output_text',text:'План проверен. Ожидаю подтверждения.'}]}];
    step++;return {status:'completed',output};
  };
}
test('обычный план: все задачи целиком, до сроков и без пересечений',()=>{
  const day=seed(DATE),plan=planOf(day);assert.equal(plan.placements.length,4);assert.deepEqual(plan.unplaced,[]);assert.equal(validatePlan(day,plan).ok,true);
});
test('код обнаруживает пересечения, изменение длительности, сроков и скрытую задачу',()=>{
  const day=seed(DATE),plan=planOf(day);plan.placements[0].start='10:00';plan.placements[0].end='18:30';plan.placements.pop();
  const v=validatePlan(day,plan);assert.equal(v.ok,false);for(const word of ['Пересечение','длительность','срок','скрыта'])assert.ok(v.errors.some(e=>e.toLowerCase().includes(word.toLowerCase())));
});
test('без разрешения пользователя save_plan не записывает календарь',()=>{
  const s=fixture(),before=s.day(DATE),p=proposal(s);assert.equal(s.apply(p.proposalId).ok,false);assert.deepEqual(s.day(DATE),before);s.close();
});
test('отказ: календарь не меняется, отклонённое предложение применить нельзя',()=>{
  const s=fixture(),before=s.day(DATE),p=proposal(s);s.mutate(x=>x.proposals.find(p=>p.id===x.proposals[0].id).status='rejected');assert.throws(()=>s.apply(p.proposalId,{authorized:true}));assert.deepEqual(s.day(DATE),before);s.close();
});
test('подтверждение и повторное чтение: интервалы сохранены, повтор не создаёт дубли',()=>{
  const s=fixture(),fixed=s.day(DATE).events,p=proposal(s);assert.equal(s.apply(p.proposalId,{authorized:true}).ok,true);assert.equal(s.verify(p.proposalId).ok,true);const events=s.day(DATE).events;assert.equal(s.apply(p.proposalId,{authorized:true}).idempotent,true);assert.deepEqual(s.day(DATE).events,events);assert.deepEqual(events.filter(e=>e.kind==='fixed'),fixed);assert.equal(events.length,7);s.close();
});
test('новая срочная задача: все пять задач помещаются, есть объяснённые изменения',()=>{
  const s=fixture(),p=proposal(s);s.apply(p.proposalId,{authorized:true});const before=s.day(DATE).events;s.mutate(x=>x.days[DATE].tasks.push(taskInput({title:'Срочный расчёт',duration:60,priority:'high',deadline:'13:00'})));const day=s.day(DATE),plan=planOf(day);assert.equal(plan.placements.length,5);assert.equal(validatePlan(day,plan).ok,true);assert.ok(changes(day,plan).some(c=>c.type==='move'));proposal(s);assert.deepEqual(s.day(DATE).events,before);s.close();
});
test('перегрузка: нельзя скрыть остаток, менять сроки и сокращать длительности',()=>{
  const s=fixture(),p=proposal(s);s.apply(p.proposalId,{authorized:true});
  s.mutate(x=>x.days[DATE].tasks.push(taskInput({title:'Срочный расчёт',duration:60,priority:'high',deadline:'13:00'}),taskInput({title:'Правки заказчика',duration:60,priority:'high',deadline:'18:00'})));
  const day=s.day(DATE),plan=planOf(day);assert.ok(plan.unplaced.length);assert.equal(plan.unplaced.length+plan.placements.length,6);assert.ok(plan.alternatives.length);assert.equal(validatePlan(day,plan).ok,true);assert.equal(plan.placements.reduce((n,p)=>n+(Number(p.end.slice(0,2))*60+Number(p.end.slice(3)))-(Number(p.start.slice(0,2))*60+Number(p.start.slice(3))),0),360);assert.ok(plan.placements.every(p=>day.tasks.find(t=>t.id===p.taskId).priority!=='low'));s.close();
});
test('устаревший план не применяется после изменения исходных задач или событий',()=>{
  for(const mutate of [s=>s.days[DATE].tasks[0].duration=95,s=>s.days[DATE].events[0].end='11:10']){
    const s=fixture(),p=proposal(s);s.mutate(mutate);const before=s.day(DATE);const r=s.apply(p.proposalId,{authorized:true});assert.equal(r.stale,true);assert.deepEqual(s.day(DATE),before);assert.equal(s.read().proposals[0].status,'stale');s.close();
  }
});
test('маленький лимит: одно обращение, журнал сохранён, календарь не изменён',async()=>{
  const s=fixture(),before=s.day(DATE);s.mutate(s=>s.maxSteps=1);const a=new Agent(s,{modelCall:scriptedModel(before)}),r=a.start(DATE);await a.active.get(DATE);const run=s.read().runs.find(x=>x.id===r.id);assert.equal(run.steps,1);assert.equal(run.status,'limit');assert.ok(run.log.some(e=>e.name==='get_tasks'));assert.deepEqual(s.day(DATE),before);s.close();
});
test('модель видит ошибку проверки и исправляет план в пределах лимита',async()=>{
  const s=fixture(),a=new Agent(s,{modelCall:scriptedModel(s.day(DATE),{invalidFirst:true})}),r=a.start(DATE);await a.active.get(DATE);const run=s.read().runs.find(x=>x.id===r.id),checks=run.log.filter(e=>e.name==='check_plan');assert.equal(checks[0].result.ok,false);assert.equal(checks[1].result.ok,true);assert.equal(run.status,'proposed');assert.equal(s.day(DATE).events.length,3);s.close();
});
test('ошибка API: нет повторов и ложного успешного результата',async()=>{
  const s=fixture();let calls=0;const a=new Agent(s,{modelCall:async()=>{calls++;throw Error('API недоступен');}}),r=a.start(DATE);await a.active.get(DATE);assert.equal(calls,1);assert.equal(s.read().runs.find(x=>x.id===r.id).status,'error');assert.equal(s.day(DATE).events.length,3);s.close();
});
test('однократный отложенный запуск: не раньше срока, ровно один раз, ждёт подтверждения',async()=>{
  const s=fixture();const now=Date.now();s.mutate(s=>s.schedules.push({id:'job',date:DATE,at:new Date(now+60000).toISOString(),status:'pending'}));const a=new Agent(s,{modelCall:scriptedModel(s.day(DATE))});await tickSchedules(s,a,now);assert.equal(s.read().runs.length,0);await tickSchedules(s,a,now+60000);await tickSchedules(s,a,now+60001);await a.active.get(DATE);await new Promise(r=>setImmediate(r));assert.equal(s.read().runs.length,1);assert.equal(s.read().runs[0].trigger,'schedule');assert.equal(s.read().schedules[0].status,'done');assert.equal(s.read().proposals[0].status,'pending');assert.equal(s.day(DATE).events.length,3);s.close();
});
test('без изменений: актуальность проверяется кодом, лишнее предложение не создаётся',async()=>{
  const s=fixture(),p=proposal(s);s.apply(p.proposalId,{authorized:true});let step=0;
  const a=new Agent(s,{modelCall:async()=>({status:'completed',output:step++===0?['get_tasks','read_calendar','report_current'].map(name=>({type:'function_call',call_id:name,name,arguments:'{}'})):[{type:'message',content:[{type:'output_text',text:'План актуален, перепланирование не требуется'}]}]})});
  const r=a.start(DATE);await a.active.get(DATE);assert.equal(s.read().runs.find(x=>x.id===r.id).status,'current');assert.equal(s.read().proposals.length,1);s.close();
});
test('данные сохраняются в SQLite после закрытия и повторного запуска',()=>{
  const dir=mkdtempSync(join(tmpdir(),'focus-test-')),path=join(dir,'test.sqlite');let s=new Store(path);s.mutate(s=>s.days[DATE]=seed(DATE));const p=proposal(s);s.apply(p.proposalId,{authorized:true});s.close();s=new Store(path);assert.equal(s.day(DATE).events.length,7);assert.equal(s.verify(p.proposalId).ok,true);s.close();rmSync(dir,{recursive:true});
});
test('диалог открывается после подтверждения и передаёт историю следующему обращению',async()=>{
  const s=fixture(),a=new Agent(s,{modelCall:scriptedModel(s.day(DATE))});
  assert.equal(s.conversation(DATE).active,false);
  const first=a.start(DATE,'Составь первоначальный план.');await a.active.get(DATE);
  assert.equal(s.conversation(DATE).active,false);
  const p=s.read().proposals[0];s.apply(p.id,{authorized:true});s.updateRun(first.id,{status:'saved',message:'План сохранён и проверен.'});
  assert.equal(s.conversation(DATE).active,true);
  const before=s.day(DATE),startedAt=s.conversation(DATE).startedAt;let step=0;
  const next=new Agent(s,{modelCall:async request=>{
    assert.ok(request.input.some(m=>m.role==='user'&&m.content==='Составь первоначальный план.'));
    assert.ok(request.input.some(m=>m.role==='assistant'&&m.content==='План сохранён и проверен.'));
    if(step++===0)return {status:'completed',output:['get_tasks','read_calendar'].map(name=>({type:'function_call',name,call_id:name,arguments:'{}'}))};
    return {status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Отчёт завершится в 12:30, до срока 13:00.'}]}]};
  }});
  const second=next.start(DATE,'Почему отчёт стоит на это время?');await next.active.get(DATE);
  assert.equal(s.read().runs.find(r=>r.id===second.id).status,'answered');
  assert.deepEqual(s.day(DATE),before);
  const chat=s.conversation(DATE);assert.equal(chat.startedAt,startedAt);assert.equal(chat.messages.filter(m=>m.role==='user').length,2);assert.equal(chat.messages.at(-1).text,'Отчёт завершится в 12:30, до срока 13:00.');s.close();
});
test('ответ в диалоге без чтения актуальных данных не объявляется успешным',async()=>{
  const s=fixture(),p=proposal(s);s.apply(p.proposalId,{authorized:true});
  const a=new Agent(s,{modelCall:async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Всё готово.'}]}]})});
  const r=a.start(DATE,'Проверь данные.');await a.active.get(DATE);assert.equal(s.read().runs.find(x=>x.id===r.id).status,'error');s.close();
});
test('новое сообщение в диалоге готовит предложение без самостоятельной записи',async()=>{
  const s=fixture(),a=new Agent(s,{modelCall:scriptedModel(s.day(DATE))}),first=a.start(DATE);await a.active.get(DATE);
  const p=s.read().proposals[0];s.apply(p.id,{authorized:true});s.updateRun(first.id,{status:'saved'});
  s.mutate(x=>x.days[DATE].tasks.push(taskInput({title:'Срочный расчёт',duration:60,priority:'high',deadline:'13:00'})));
  const before=s.day(DATE).events,next=new Agent(s,{modelCall:scriptedModel(s.day(DATE))}),r=next.start(DATE,'Учти срочную задачу. Сначала покажи изменения.');await next.active.get(DATE);
  assert.equal(s.read().runs.find(x=>x.id===r.id).status,'proposed');assert.deepEqual(s.day(DATE).events,before);
  const proposal=s.read().proposals.at(-1);assert.equal(proposal.status,'pending');assert.equal(proposal.plan.placements.length,5);assert.equal(s.apply(proposal.id).ok,false);s.apply(proposal.id,{authorized:true});assert.equal(s.verify(proposal.id).ok,true);s.close();
});
test('диалог не маскирует ошибочную проверку плана текстовым успешным ответом',async()=>{
  const s=fixture(),p=proposal(s);s.apply(p.proposalId,{authorized:true});const before=s.day(DATE);let step=0;
  const bad={...planOf(before),placements:[]};
  const a=new Agent(s,{modelCall:async()=>({status:'completed',output:step++===0?['get_tasks','read_calendar','check_plan'].map(name=>({type:'function_call',name,call_id:name,arguments:JSON.stringify(name==='check_plan'?bad:{})})):[{type:'message',content:[{type:'output_text',text:'План готов.'}]}]})});
  const r=a.start(DATE,'Предложи новый план.');await a.active.get(DATE);assert.equal(s.read().runs.find(x=>x.id===r.id).status,'error');assert.deepEqual(s.day(DATE),before);s.close();
});
test('учебные кнопки: видимые записи, отсутствие дублей и неизменный календарь',async()=>{
  const store=fixture(),{server,agent}=createApp({store,modelCall:scriptedModel(store.day(DATE))});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
  const post=async(path,body={})=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({date:DATE,...body})});assert.ok(r.ok);return r.json();};
  try{
    await post('/api/run');await agent.active.get(DATE);await post('/api/approve',{proposalId:store.read().proposals[0].id});const events=store.day(DATE).events;
    const urgent=await Promise.all([post('/api/lab/task',{scenario:'urgent'}),post('/api/lab/task',{scenario:'urgent'})]);assert.equal(urgent.filter(r=>r.added).length,1);assert.equal(store.day(DATE).tasks.length,5);
    await post('/api/lab/task',{scenario:'overload'});await post('/api/settings',{maxSteps:1,announce:true});
    const state=await(await fetch(base+'/api/state?date='+DATE)).json();assert.equal(state.day.tasks.length,6);assert.deepEqual(state.day.events,events);assert.equal(state.runs.length,1);assert.equal(state.maxSteps,1);
    assert.equal(state.conversation.messages.filter(m=>m.kind==='activity').length,3);assert.ok(state.conversation.messages.some(m=>m.kind==='activity'&&m.text.includes('Срочный расчёт')));assert.ok(state.labActivity.text.includes('Лимит установлен: 1'));
  }finally{await new Promise(r=>server.close(r));store.close();}
});
test('HTTP API: фоновый анализ, отказ, сброс, запись и защита от cross-origin',async()=>{
  const store=fixture(),{server,agent}=createApp({store,modelCall:scriptedModel(store.day(DATE))});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
  const post=async(path,body={},extra={})=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify({date:DATE,...body})});return {status:r.status,data:await r.json()};};
  try{
    assert.equal((await post('/api/seed',{}, {Origin:'https://evil.example'})).status,403);
    const run=await post('/api/run');assert.equal(run.status,202);await agent.active.get(DATE);const p=store.read().proposals[0];assert.equal((await post('/api/approve',{proposalId:p.id})).data.verified,true);assert.equal((await post('/api/approve',{proposalId:p.id})).data.idempotent,true);assert.equal(store.day(DATE).events.length,7);
    assert.equal((await fetch(base+'/.env.local')).status,404);
    const page=await fetch(base+'/');assert.equal(page.status,200);
    const csp=page.headers.get('Content-Security-Policy');
    assert.ok(csp.includes(`style-src 'self' '${ANNOTATION_STYLE_HASH}'`));
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline')&&!csp.includes('unsafe-eval'));
    const confirmedState=await (await fetch(base+'/api/state?date='+DATE)).json();assert.equal(confirmedState.conversation.active,true);assert.ok(confirmedState.conversation.messages.some(m=>m.kind==='saved'));
    await post('/api/seed');const resetState=await (await fetch(base+'/api/state?date='+DATE)).json();assert.equal(resetState.conversation.active,false);assert.equal(resetState.conversation.messages.length,0);
  }finally{await new Promise(r=>server.close(r));store.close();}
});
