// Runs against the real, already running local application. This script uses
// the server's credentials and never reads or prints the API key.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { validatePlan } from '../src/core.mjs';

const base='http://localhost:3212',date='2026-12-14',report={date,timezone:'Europe/Moscow',model:'gpt-6-luna',effort:'xhigh',startedAt:new Date().toISOString(),checks:[]};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function api(path,body){const r=await fetch(base+path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify({date,...body}):undefined});const d=await r.json();if(!r.ok)throw Error(d.error||JSON.stringify(d));return d;}
const get=()=>api('/api/state?date='+date);
async function waitRun(id){let last='';for(let i=0;i<240;i++){const s=await get(),r=s.runs.find(r=>r.id===id);if(!r)throw Error('Run not found');const progress=`${r.status} ${r.steps}/${r.maxSteps}`;if(progress!==last){console.log(progress);last=progress;}if(r.status!=='running')return {s,r};await sleep(1000);}throw Error('Timeout waiting for agent');}
async function run(){const {runId}=await api('/api/run',{});const result=await waitRun(runId);if(!['proposed','current','limit'].includes(result.r.status))throw Error(result.r.message);return result;}
async function reset(){await api('/api/seed',{});await api('/api/settings',{maxSteps:10});}
const urgent=()=>api('/api/task',{title:'Срочный расчёт',duration:60,priority:'high',deadline:'13:00'});
async function initial(){const result=await run();assert.equal(result.r.status,'proposed');await api('/api/approve',{proposalId:result.s.proposals[0].id});return get();}
const record=(name,result)=>{report.checks.push({name,passed:true,at:new Date().toISOString(),...result});console.log('PASS: '+name);};
async function save(){await writeFile('docs/live-checks.json',JSON.stringify(report,null,2)+'\n');}

try{
  let state=await get();const job=state.schedules.find(j=>j.status==='pending'||j.status==='running'||j.status==='done');
  if(job){
    console.log('Проверяю назначенный через интерфейс запуск через минуту…');
    const before=JSON.stringify(state.day.events);
    let result;
    for(let i=0;i<150;i++){state=await get();const j=state.schedules.find(j=>j.id===job.id);if(j.runId){result=await waitRun(j.runId);break;}await sleep(1000);}
    assert.ok(result,'Scheduled run started');assert.equal(result.r.trigger,'schedule');assert.equal(result.r.status,'proposed');assert.equal(JSON.stringify(result.s.day.events),before);assert.equal(result.s.proposals[0].plan.placements.length,5);
    const p=result.s.proposals[0];assert.ok(p.changes.some(c=>c.type==='move'));const applied=await api('/api/approve',{proposalId:p.id});assert.equal(applied.verified,true);assert.equal((await api('/api/approve',{proposalId:p.id})).idempotent,true);
    record('Запуск по расписанию',{runId:result.r.id,steps:result.r.steps,scheduledAt:job.at,startedAt:result.r.startedAt,calendarUnchangedBeforeApproval:true,verified:true,changes:p.changes});await save();
  }
  console.log('Обычное планирование');await reset();let before=await get();let result=await run();let p=result.s.proposals[0];assert.equal(result.r.status,'proposed');assert.deepEqual(result.s.day.events,before.day.events);assert.equal(validatePlan(result.s.day,p.plan).ok,true);assert.equal((await api('/api/approve',{proposalId:p.id})).verified,true);assert.equal((await api('/api/approve',{proposalId:p.id})).idempotent,true);state=await get();assert.equal(state.day.events.length,7);record('Обычное планирование',{runId:result.r.id,steps:result.r.steps,verified:true,idempotent:true,plan:p.plan});await save();
  console.log('Отказ пользователя');await reset();before=await get();result=await run();p=result.s.proposals[0];await api('/api/reject',{proposalId:p.id});state=await get();assert.deepEqual(state.day.events,before.day.events);record('Отказ пользователя',{runId:result.r.id,steps:result.r.steps,calendarUnchanged:true});await save();
  console.log('Срочная задача');await reset();await initial();await urgent();before=await get();result=await run();p=result.s.proposals[0];assert.equal(result.r.status,'proposed');assert.equal(p.plan.unplaced.length,0);assert.equal(p.plan.placements.length,5);assert.ok(p.changes.some(c=>c.type==='move'));assert.deepEqual(result.s.day.events,before.day.events);assert.equal((await api('/api/approve',{proposalId:p.id})).verified,true);record('Новая срочная задача',{runId:result.r.id,steps:result.r.steps,calendarUnchangedBeforeApproval:true,verified:true,changes:p.changes});await save();
  console.log('Перегрузка');await reset();await initial();await urgent();await api('/api/task',{title:'Правки заказчика',duration:60,priority:'high',deadline:'18:00'});before=await get();result=await run();p=result.s.proposals[0];assert.equal(result.r.status,'proposed');assert.ok(p.plan.unplaced.length);assert.equal(p.plan.placements.length+p.plan.unplaced.length,6);assert.ok(p.plan.alternatives.length);assert.deepEqual(result.s.day.events,before.day.events);assert.equal((await api('/api/approve',{proposalId:p.id})).verified,true);state=await get();assert.deepEqual(state.day.tasks,before.day.tasks);record('Задач больше, чем доступного времени',{runId:result.r.id,steps:result.r.steps,remainingTasksPreserved:true,calendarUnchangedBeforeApproval:true,plan:p.plan});await save();
  console.log('Маленький лимит');await reset();before=await get();await api('/api/settings',{maxSteps:1});result=await run();assert.equal(result.r.status,'limit');assert.equal(result.r.steps,1);assert.deepEqual(result.s.day.events,before.day.events);record('Маленький лимит',{runId:result.r.id,steps:result.r.steps,status:result.r.status,calendarUnchanged:true});await save();
  console.log('Восстанавливаю исходный сценарий для совместного тестирования');await reset();result=await run();assert.equal(result.r.status,'proposed');report.readyProposalId=result.s.proposals[0].id;report.finishedAt=new Date().toISOString();await save();console.log('Готово: исходный проверенный план ожидает решения пользователя.');
}catch(e){report.failure=e.message;await save();console.error(e);process.exitCode=1;}
