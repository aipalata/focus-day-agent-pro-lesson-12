import {randomUUID,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';
import {isDeepStrictEqual} from 'node:util';
import {Store} from './store.mjs';
import {createApp} from './server.mjs';
import {Agent,callOpenAI,SCHEDULE_GOAL} from './agent.mjs';

// Only the server knows FOCUS_BACKEND_TOKEN. The public key alone cannot read data.
export class SupabaseBackend {
  constructor({url,key,token,fetcher=fetch}){if(!url||!key||!token)throw Error('Не настроено облачное хранилище Фокуса.');Object.assign(this,{url,key,token,fetcher});}
  async call(action,args={}){
    const r=await this.fetcher(`${this.url}/rest/v1/rpc/focus_backend`,{method:'POST',headers:{apikey:this.key,'Content-Type':'application/json'},body:JSON.stringify({p_action:action,p_token:this.token,...args}),signal:AbortSignal.timeout(15000)});
    if(!r.ok){const e=Error('Облачное хранилище недоступно. Повторите позже.');e.status=503;throw e;}return r.json();
  }
  read(id){return this.call('read',{p_workspace:id});}
  acquire(id,lease){return this.call('lock',{p_workspace:id,p_lease:lease});}
  write(id,lease,snapshot,release=true){const due=snapshot.runs.some(r=>r.status==='running')?new Date().toISOString():snapshot.schedules.filter(j=>j.status==='pending').map(j=>j.at).sort()[0]||null;return this.call(release?'commit':'checkpoint',{p_workspace:id,p_lease:lease,p_state:snapshot,p_due:due});}
  release(id,lease){return this.call('release',{p_workspace:id,p_lease:lease});}
  due(){return this.call('due');}
  reserve(){return this.call('reserve');}
}

export class CloudFocus {
  constructor({backend,modelCall=callOpenAI}){Object.assign(this,{backend,modelCall});}
  instance(snapshot){const store=new Store(':memory:');if(snapshot)store.importSnapshot(snapshot);return store;}
  async withWorkspace(id,operation){
    const lease=randomUUID(),locked=await this.backend.acquire(id,lease);
    if(locked.busy){const e=Error('Агент ещё работает. Дождитесь завершения анализа.');e.status=409;throw e;}
    const store=this.instance(locked.snapshot);
    try{
      const checkpoint=()=>this.backend.write(id,lease,store.read(),false);
      const result=await operation(store,checkpoint);
      const snapshot=store.read();await this.backend.write(id,lease,snapshot);
      const reread=await this.backend.read(id);
      if(!isDeepStrictEqual(reread.snapshot.days,snapshot.days))throw Error('Повторное чтение Supabase не подтвердило запись календаря.');
      return result;
    }catch(e){await this.backend.release(id,lease).catch(()=>{});throw e;}finally{store.close();}
  }
  async request(id,{path,method='GET',body={},headers={}}){
    const invoke=async store=>{
      const app=createApp({store,recover:false,scheduler:false,deferRuns:true});
      try{
        const req=Readable.from(method==='GET'?[]:[JSON.stringify(body)]);Object.assign(req,{method,url:path,headers:{host:'focus.local','content-type':'application/json',...headers}});
        let status,data;
        await app.handler(req,{writeHead(code){status=code;},end(raw){data=raw?JSON.parse(raw):null;}});
        if(data&&path.startsWith('/api/state'))data.storage='Supabase PostgreSQL';
        return {status,data};
      }finally{app.server.close();}
    };
    if(method==='GET'){
      let saved=await this.backend.read(id);
      if(!saved?.snapshot){await this.withWorkspace(id,()=>null);saved=await this.backend.read(id);}
      const store=this.instance(saved.snapshot);try{return await invoke(store);}finally{store.close();}
    }
    return this.withWorkspace(id,async store=>{
      if(store.read().runs.some(r=>r.status==='running')){const e=Error('Дождитесь завершения текущего анализа.');e.status=409;throw e;}
      return invoke(store);
    });
  }
  async process(id,runId=null){
    try{return await this.withWorkspace(id,async(store,checkpoint)=>{
      let run=store.read().runs.find(r=>(!runId||r.id===runId)&&r.status==='running');
      let job;
      if(!runId&&!run){
        job=store.read().schedules.find(j=>j.status==='pending'&&Date.parse(j.at)<=Date.now());
        if(!job)return false;
        if(store.read().runs.some(r=>r.status==='running'))return false;
        run=new Agent(store).start(job.date,SCHEDULE_GOAL,'schedule',{defer:true});
        store.mutate(s=>Object.assign(s.schedules.find(j=>j.id===job.id),{status:'running',runId:run.id,startedAt:new Date().toISOString()}));
      }
      if(!run)return false;
      if(run.cloudStartedAt){store.updateRun(run.id,{status:'error',message:'Облачный запуск был прерван. Журнал сохранён; запустите анализ заново.',finishedAt:new Date().toISOString()});store.mutate(s=>{for(const j of s.schedules)if(j.runId===run.id&&j.status==='running'){j.status='error';j.finishedAt=new Date().toISOString();}});return false;}
      store.updateRun(run.id,{cloudStartedAt:new Date().toISOString()});await checkpoint();
      const deadline=Date.now()+150000;
      const agent=new Agent(store,{modelCall:async request=>{
        await checkpoint();
        if(Date.now()>deadline)throw Error('Достигнут лимит времени облачного запуска. Календарь не изменён.');
        await this.backend.reserve();return this.modelCall(request);
      }});
      await agent.execute(run);
      if(job)store.mutate(s=>{const r=s.runs.find(r=>r.id===run.id);Object.assign(s.schedules.find(j=>j.id===job.id),{status:['error','limit'].includes(r.status)?'error':'done',finishedAt:new Date().toISOString()});});
      await checkpoint();return true;
    });}catch(e){if(e.status===409)return false;throw e;}
  }
  async tick(){const ids=await this.backend.due();const results=await Promise.all(ids.slice(0,4).map(id=>this.process(id)));return {started:results.filter(Boolean).length};}
}
export function productionService(env=process.env){return new CloudFocus({backend:new SupabaseBackend({url:env.SUPABASE_URL,key:env.SUPABASE_PUBLISHABLE_KEY,token:env.FOCUS_BACKEND_TOKEN})});}
export function validCronToken(value,expected){if(!value||!expected)return false;const a=Buffer.from(value),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);}
