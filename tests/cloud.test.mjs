import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {CloudFocus,validCronToken} from '../src/cloud.mjs';
import {solve} from '../src/core.mjs';
class Backend{
  constructor(){this.rows=new Map();this.locks=new Map();this.calls=0;}
  async read(id){return {snapshot:structuredClone(this.rows.get(id))};}
  async acquire(id,lease){if(this.locks.has(id))return {busy:true};this.locks.set(id,lease);return this.read(id);}
  async write(id,lease,snapshot,release=true){assert.equal(this.locks.get(id),lease);const jsonb=v=>Array.isArray(v)?v.map(jsonb):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort((a,b)=>a.length-b.length||a.localeCompare(b)).map(k=>[k,jsonb(v[k])])):v;this.rows.set(id,jsonb(snapshot));if(release)this.locks.delete(id);}
  async release(id,lease){if(this.locks.get(id)===lease)this.locks.delete(id);}
  async reserve(){this.calls++;}
  async due(){return [...this.rows.keys()];}
}
const date='2026-12-14';
const request=(service,id,path,body)=>service.request(id,{path:'/api/'+path,method:body?'POST':'GET',body});
function responder(){let step=0,plan;return async req=>{
  step++;const call=(name,args={})=>({type:'function_call',name,arguments:JSON.stringify(args),call_id:randomUUID()});
  if(step===1)return {output:[call('get_tasks'),call('read_calendar')]};
  if(step===2){const outputs=req.input.filter(x=>x.type==='function_call_output').map(x=>JSON.parse(x.output));const tasks=outputs.find(x=>x.tasks).tasks,cal=outputs.find(x=>x.events);plan=solve({date,start:cal.workHours.start,end:cal.workHours.end,tasks,events:cal.events});delete plan.nodes;delete plan.searchComplete;return {output:[call('check_plan',plan)]};}
  if(step===3)return {output:[call('prepare_plan',plan)]};
  return {output:[{type:'message',content:[{type:'output_text',text:'Проверенное предложение ожидает подтверждения.'}]}]};
};}
test('cloud: независимые области, реальное повторное чтение, подтверждение и защита от дублей',async()=>{
  const backend=new Backend(),service=new CloudFocus({backend,modelCall:responder()}),id=randomUUID(),other=randomUUID();
  await request(service,id,'seed',{date});const before=(await request(service,id,'state?date='+date)).data.day;
  const started=await request(service,id,'run',{date});assert.equal(started.status,202);
  await assert.rejects(request(service,id,'seed',{date}),/Дождитесь/);
  assert.equal(await service.process(id,started.data.runId),true);
  const state=(await request(service,id,'state?date='+date)).data;
  assert.equal(state.runs[0].status,'proposed');assert.deepEqual(state.day.events,before.events);assert.equal(backend.calls,4);
  const recreated=new CloudFocus({backend});const body={date,proposalId:state.proposals[0].id};
  const approved=await request(recreated,id,'approve',body);assert.equal(approved.data.verified,true);
  assert.equal((await request(recreated,id,'approve',body)).data.idempotent,true);
  assert.equal((await request(recreated,id,'state?date='+date)).data.day.events.length,7);
  assert.equal((await request(recreated,id,'state?date='+date)).data.needsReview,false);
  assert.equal((await request(recreated,other,'state?date='+date)).data.day.events.length,3);
});
test('cloud: блокировка, прерванный запуск и секрет cron',async()=>{
  const backend=new Backend(),service=new CloudFocus({backend}),id=randomUUID(),lease=randomUUID();
  await backend.acquire(id,lease);await assert.rejects(service.withWorkspace(id,()=>null),/Агент ещё работает/);await backend.release(id,lease);
  await request(service,id,'seed',{date});const r=await request(service,id,'run',{date});
  await service.withWorkspace(id,store=>store.updateRun(r.data.runId,{cloudStartedAt:new Date().toISOString()}));
  assert.equal(await service.process(id,r.data.runId),false);const state=(await request(service,id,'state?date='+date)).data;assert.equal(state.runs[0].status,'error');assert.equal(state.day.events.length,3);
  assert.equal(validCronToken('Bearer abc','Bearer abc'),true);assert.equal(validCronToken('Bearer wrong','Bearer abc'),false);assert.equal(validCronToken('',undefined),false);
});
