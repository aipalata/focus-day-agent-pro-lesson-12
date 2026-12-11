import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { Agent, DEFAULT_GOAL, tickSchedules } from './agent.mjs';
import { id, validDate, seed, taskInput, minute, fingerprint, MODEL, EFFORT, ZONE } from './core.mjs';

// Exact inline stylesheet injected by the desktop browser's annotation tool
// (ChatGPT desktop 26.1204.51411). Without this hash the tool hides the native
// cursor while CSP blocks its replacement cursor and selection overlay.
// Allow only this stylesheet; keep inline scripts and other inline CSS blocked.
export const ANNOTATION_STYLE_HASH='sha256-ZzewhgBFITQeUHvM5w6+OEK1cxiNvPd1ERZK8Kga1C8=';
export const PAGE_CSP=`default-src 'self'; style-src 'self' '${ANNOTATION_STYLE_HASH}'; font-src 'self'; img-src 'self' data:; connect-src 'self'; script-src 'self'; frame-ancestors 'none'`;

export function createApp({store=new Store(),modelCall,recover=true,scheduler=true,deferRuns=false}={}) {
  const agent=new Agent(store,{modelCall});
  if(recover)store.recover();
  const root=resolve(fileURLToPath(new URL('../public/',import.meta.url)));
  const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
  const handler=async(req,res)=>{
    try {
      const url=new URL(req.url,'http://localhost');
      if(url.pathname.startsWith('/api/')) {
        // Same-origin writes protect the local API against drive-by websites.
        if(req.method!=='GET' && req.headers.origin && req.headers.origin!==`http://${req.headers.host}` && req.headers.origin!==`https://${req.headers.host}`) return json(res,403,{error:'Запрос должен исходить из приложения.'});
        let body={};
        if(req.method!=='GET') {
          if(!req.headers['content-type']?.startsWith('application/json')) return json(res,415,{error:'Ожидается application/json.'});
          let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>64000)return json(res,413,{error:'Слишком большой запрос.'});}
          try{body=JSON.parse(raw||'{}');}catch{return json(res,400,{error:'Некорректный JSON.'});}
        }
        const date=String(body.date||url.searchParams.get('date')||Object.keys(store.read().days).sort().at(-1));
        if(!validDate(date)) return json(res,400,{error:'Некорректная дата.'});
        if(req.method==='GET'&&url.pathname==='/api/state') {
          const s=store.read();
          const day=s.days[date]||{date,start:'09:00',end:'18:00',tasks:[],events:[]};
          const saved=s.proposals.filter(p=>p.date===date&&p.status==='applied').at(-1);
          const needsReview=Boolean(saved&&day.events.some(e=>e.kind==='task')&&saved.appliedHash!==fingerprint(day));
          return json(res,200,{day,dayHash:fingerprint(day),needsReview,labActivity:(s.activities||[]).filter(a=>a.date===date).at(-1)||null,conversation:store.conversation(date),runs:s.runs.filter(r=>r.date===date).slice(-30).reverse(),proposals:s.proposals.filter(p=>p.date===date).slice(-30).reverse(),schedules:s.schedules.filter(j=>j.date===date).slice(-20).reverse(),maxSteps:s.maxSteps,timezone:ZONE,model:MODEL,effort:EFFORT,apiConfigured:Boolean(process.env.OPENAI_API_KEY),defaultGoal:DEFAULT_GOAL});
        }
        if(req.method!=='POST') return json(res,404,{error:'Маршрут не найден.'});
        store.ensureDay(date);
        if(url.pathname==='/api/seed') {
          if(agent.active.has(date)) throw new Error('Дождитесь завершения агента перед сбросом данных.');
          store.mutate(s=>{s.days[date]=seed(date);if(s.conversationStarts)delete s.conversationStarts[date];s.activities=(s.activities||[]).filter(a=>a.date!==date);for(const p of s.proposals)if(p.date===date&&p.status!=='superseded'){p.previousStatus=p.status;p.status='superseded';}for(const j of s.schedules)if(j.date===date&&j.status==='pending')j.status='cancelled';});
          store.activity(date,'Восстановлены исходные учебные данные: 4 задачи и 3 фиксированных события. Составьте и подтвердите первый план, затем добавляйте задачи для проверки срочности или перегрузки.');
          return json(res,200,{ok:true,message:'Исходные учебные данные восстановлены. История запусков сохранена.'});
        }
        if(url.pathname==='/api/lab/task')return json(res,200,store.addLabTask(date,body.scenario));
        if(url.pathname==='/api/task') {
          const task=taskInput(body);
          store.mutate(s=>{if(s.days[date].tasks.length>=12)throw new Error('Учебный режим поддерживает до 12 задач на день.');s.days[date].tasks.push(task);});
          return json(res,201,{ok:true,task});
        }
        if(url.pathname==='/api/task/update') {
          const task=taskInput(body);
          store.mutate(s=>{const t=s.days[date].tasks.find(t=>t.id===body.id);if(!t)throw new Error('Задача не найдена.');Object.assign(t,task,{id:body.id});});
          return json(res,200,{ok:true,message:'Задача обновлена. Сохранённое расписание может требовать пересмотра.'});
        }
        if(url.pathname==='/api/event') {
          const start=minute(body.start),end=minute(body.end),title=String(body.title??'').trim();
          if(!title||title.length>180||!Number.isFinite(start)||!Number.isFinite(end)||start>=end||start<540||end>1080)throw new Error('Укажите название и интервал в пределах 09:00–18:00.');
          store.mutate(s=>{const events=s.days[date].events;if(events.some(e=>minute(e.start)<end&&start<minute(e.end)))throw new Error('Событие пересекается с календарём.');events.push({id:id(),title,start:body.start,end:body.end,kind:'fixed'});});
          return json(res,201,{ok:true});
        }
        if(url.pathname==='/api/settings') {
          if(!Number.isInteger(body.maxSteps)||body.maxSteps<1||body.maxSteps>20)throw new Error('Лимит должен быть от 1 до 20.');
          store.mutate(s=>s.maxSteps=body.maxSteps);
          const message=`Лимит установлен: ${body.maxSteps} ${body.maxSteps===1?'обращение':[2,3,4].includes(body.maxSteps)?'обращения':'обращений'} к модели. ${body.maxSteps===1?'Теперь запустите проверку задач агентом: он должен остановиться по лимиту и сохранить промежуточный журнал.':'Новый лимит будет использован при следующем запуске агента.'}`;
          if(body.announce===true)store.activity(date,message);
          return json(res,200,{ok:true,message});
        }
        if(url.pathname==='/api/run') {
          const goal=String(body.goal||DEFAULT_GOAL).trim();if(goal.length>4000)throw new Error('Поручение слишком длинное.');
          const run=agent.start(date,goal,'manual',{defer:deferRuns});return json(res,202,{ok:true,runId:run.id});
        }
        if(url.pathname==='/api/approve') {
          const p=store.read().proposals.find(p=>p.id===body.proposalId);
          if(!p||p.date!==date)throw new Error('Предложение не найдено для выбранного дня.');
          if(agent.active.has(date))throw new Error('Дождитесь завершения анализа перед подтверждением.');
          const result=store.apply(body.proposalId,{authorized:true});
          if(result.ok) {
            const verification=store.verify(body.proposalId);
            store.updateRun(p.runId,{status:verification.ok?'saved':'error',message:verification.message});
            store.log(p.runId,{type:'tool',name:'save_plan',args:{proposalId:p.id,authorization:'Кнопка «Подтвердить»'},result:verification});
            return json(res,200,{...result,...verification});
          }
          return json(res,result.ok?200:409,result);
        }
        if(url.pathname==='/api/reject') {
          store.mutate(s=>{const p=s.proposals.find(p=>p.id===body.proposalId&&p.date===date);if(!p||p.status!=='pending')throw new Error('Предложение уже закрыто.');p.status='rejected';p.rejectedAt=new Date().toISOString();const r=s.runs.find(r=>r.id===p.runId);if(r){r.status='rejected';r.message='Предложение отклонено. Календарь не изменён.';}});
          return json(res,200,{ok:true,message:'Предложение отклонено. Календарь не изменён.'});
        }
        if(url.pathname==='/api/schedule') {
          const at=Date.parse(body.at);
          if(!Number.isFinite(at)||at<Date.now()+3000||at>Date.now()+31*86400000)throw new Error('Выберите будущее время в пределах 31 дня.');
          const job={id:id(),date,at:new Date(at).toISOString(),status:'pending',createdAt:new Date().toISOString()};
          store.mutate(s=>{if(s.schedules.some(j=>j.date===date&&['pending','running'].includes(j.status)))throw new Error('Проверка уже назначена. Отмените её, чтобы выбрать другое время.');s.schedules.push(job);});
          return json(res,201,{ok:true,job});
        }
        if(url.pathname==='/api/schedule/cancel') {
          store.mutate(s=>{const j=s.schedules.find(j=>j.id===body.id&&j.date===date);if(!j||j.status!=='pending')throw new Error('Можно отменить только ожидающую проверку.');j.status='cancelled';});
          return json(res,200,{ok:true});
        }
        return json(res,404,{error:'Маршрут не найден.'});
      }
      if(req.method!=='GET') {res.writeHead(405);return res.end();}
      const path=resolve(root,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
      if(!path.startsWith(root+sep)){res.writeHead(403);return res.end();}
      const data=await readFile(path);
      res.writeHead(200,{'Content-Type':({'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'}[extname(path)]||'application/octet-stream'),'X-Content-Type-Options':'nosniff','Content-Security-Policy':PAGE_CSP});res.end(data);
    }catch(e){json(res,e.code==='ENOENT'?404:400,{error:String(e.message).replace(/sk-[\w-]+/g,'[скрыто]')});}
  };
  const server=http.createServer(handler);
  let timer;
  server.on('listening',()=>{if(!scheduler)return;timer=setInterval(()=>tickSchedules(store,agent).catch(()=>{}),1000);timer.unref();});
  server.on('close',()=>clearInterval(timer));
  return {server,store,agent,handler};
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const {server}=createApp();
  const port=Number(process.env.PORT||3212);
  server.listen(port,'127.0.0.1',()=>console.log(`Фокус · План дня: http://localhost:${port}`));
}
