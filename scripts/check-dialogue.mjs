// Real-model checks in a disposable SQLite database, separate from user data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Agent, DEFAULT_GOAL } from '../src/agent.mjs';
import { seed, taskInput } from '../src/core.mjs';

const dir=mkdtempSync(join(tmpdir(),'focus-dialogue-')),path=join(dir,'dialogue.sqlite'),date='2026-12-14';
let store=new Store(path);
store.mutate(s=>s.days[date]=seed(date));
const agent=new Agent(store);
async function run(goal){const r=agent.start(date,goal);await agent.active.get(date);const result=store.read().runs.find(x=>x.id===r.id);console.log(JSON.stringify({status:result.status,steps:result.steps}));if(['error','limit'].includes(result.status))throw Error(result.message);return result;}
function approve(p){assert.equal(store.apply(p.id,{authorized:true}).ok,true);const v=store.verify(p.id);assert.equal(v.ok,true);store.updateRun(p.runId,{status:'saved',message:v.message});}
try{
  console.log('Первый план → подтверждение → открытие диалога');
  assert.equal(store.conversation(date).active,false);await run(DEFAULT_GOAL);let p=store.read().proposals.at(-1);assert.equal(store.conversation(date).active,false);approve(p);const origin=store.conversation(date).startedAt;assert.equal(store.conversation(date).active,true);
  console.log('Следующее сообщение → ответ с учётом истории, без записи');
  const before=store.day(date);const reply=await run('Почему ты поставил отчёт именно на это время? Ответь по текущему плану, ничего не меняй и не готовь новое предложение.');assert.ok(['answered','current'].includes(reply.status));assert.deepEqual(store.day(date),before);assert.equal(store.read().proposals.length,1);
  console.log('Новая задача → сообщение в том же диалоге → предложение для подтверждения');
  store.mutate(s=>s.days[date].tasks.push(taskInput({title:'Срочный расчёт',duration:60,priority:'high',deadline:'13:00'})));
  const events=store.day(date).events;const update=await run('Теперь учти новую задачу «Срочный расчёт» и предложи обновлённый план. Сначала покажи изменения, календарь без подтверждения не меняй.');assert.equal(update.status,'proposed');p=store.read().proposals.at(-1);assert.equal(p.plan.placements.length,5);assert.deepEqual(store.day(date).events,events);assert.equal(store.apply(p.id).ok,false);approve(p);
  assert.equal(store.conversation(date).startedAt,origin);assert.equal(store.conversation(date).messages.filter(m=>m.role==='user').length,3);
  const count=store.conversation(date).messages.length;store.close();store=new Store(path);assert.equal(store.conversation(date).messages.length,count);
  console.log('PASS: переход после подтверждения, ответ в контексте, новое подтверждение и история после перезапуска.');
}finally{store.close();rmSync(dir,{recursive:true});}
