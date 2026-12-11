const $ = id => document.getElementById(id);
const esc = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const minute = t => Number(t.slice(0,2))*60+Number(t.slice(3));
const hhmm = n => `${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`;
const priorities={high:'Высокий',medium:'Средний',low:'Низкий'};
const statuses={running:'Анализ идёт',proposed:'Ожидает решения',saved:'План сохранён',rejected:'Предложение отклонено',current:'План актуален',answered:'Ответ готов',limit:'Достигнут лимит',error:'Ошибка',pending:'Ожидает запуска',done:'Проверка завершена',cancelled:'Отменено'};
const tools={get_tasks:'Чтение задач',read_calendar:'Чтение календаря',find_schedule:'Поиск свободных интервалов',check_plan:'Проверка ограничений',prepare_plan:'Подготовка предложения',save_plan:'Запись разрешённого плана',report_current:'Проверка актуальности'};
const taskCount=n=>`${n} ${n%10===1&&n%100!==11?'задача':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'задачи':'задач'}`;
const formatDate=(d,options={day:'numeric',month:'long'})=>new Date(d+'T12:00:00+03:00').toLocaleDateString('ru-RU',options);
const clock=d=>new Date(d).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'});
const localInput=d=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(d).replace(' ','T');
let state,date=sessionStorage.getItem('focus-date')||'',selectedRun=null,followLatest=true,loading=false,noticing,goalInitialized=false,dialogueActive=false,sending=false,chatPinned=true,labBusy=false,labMessage='',labError=false;
const htmlCache=new Map();
function html(id,content){if(htmlCache.get(id)!==content){$(id).innerHTML=content;htmlCache.set(id,content);return true;}return false;}
function notice(text,error=false){$('notice').hidden=false;$('notice').textContent=text;$('notice').classList.toggle('error',error);clearTimeout(noticing);noticing=setTimeout(()=>$('notice').hidden=true,12000);}
async function api(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify({...body,date}):undefined});const data=await r.json();if(!r.ok)throw new Error(data.error||'Не удалось выполнить запрос.');return data;}
async function refresh(){
  if(loading)return;loading=true;
  try{
    const requestedDate=date;
    const next=await api('/api/state'+(date?'?date='+encodeURIComponent(date):''));
    if(requestedDate!==date)return;
    state=next;
    if(!date){date=state.day.date;sessionStorage.setItem('focus-date',date);}
    $('date').value=date;
    if(!goalInitialized){$('goal').value=state.defaultGoal;goalInitialized=true;}
    if(document.activeElement!==$('limit'))$('limit').value=state.maxSteps;
    $('connection').textContent=state.apiConfigured?'OpenAI подключён':'Ключ не настроен';$('connection').classList.toggle('offline',!state.apiConfigured);
    render();
  }catch(e){$('connection').textContent='Нет связи с сервером';$('connection').classList.add('offline');if(!state)notice('Не удалось подключиться к серверу. Проверьте, что приложение запущено.',true);}
  finally{loading=false;}
}
function render(){
  const {day,runs,proposals,schedules}=state;
  const cloud=state.storage==='Supabase PostgreSQL';
  $('storage-label').textContent=cloud?'Supabase PostgreSQL · ключ остаётся на сервере':'Локальное хранение · ключ остаётся на сервере';
  $('schedule-description').textContent=cloud?'Агент проверит обновления автоматически. Проверки облачного расписания запускаются с точностью до минуты.':'Агент прочитает обновления и предложит пересмотр плана. Оставьте приложение и сервер включёнными.';
  const conversation=state.conversation||{active:false,messages:[]};
  if(conversation.active&&!dialogueActive){
    const lastUser=conversation.messages.filter(m=>m.role==='user').at(-1);
    const draft=$('goal').value.trim();
    if(draft===state.defaultGoal.trim()||draft===lastUser?.text.trim())$('goal').value='';
    goalInitialized=true;
  }else if(!conversation.active&&dialogueActive&&!$('goal').value){$('goal').value=state.defaultGoal;}
  dialogueActive=conversation.active;
  document.querySelector('.agent-content').classList.toggle('dialogue-mode',dialogueActive);
  $('conversation').hidden=!dialogueActive;
  $('goal-label').textContent=dialogueActive?'Новое сообщение':'Поручение агенту';
  $('goal').placeholder=dialogueActive?'Напишите следующую команду или задайте вопрос…':'Введите новое поручение агенту';
  const chat=$('conversation'),followChat=chat.scrollHeight-chat.scrollTop-chat.clientHeight<48;
  const chatChanged=html('conversation',conversation.messages.map(m=>`<div class="chat-turn ${m.role==='user'?'user':'assistant'} ${['saved','rejected','error','limit','activity'].includes(m.kind)?esc(m.kind):''}"><div class="chat-label">${m.kind==='activity'?'Учебное действие':m.role==='user'?'Вы':'Фокус'}<time>${clock(m.at)}</time></div><div class="chat-text">${esc(m.text).replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>')}</div></div>`).join(''));
  if(chatChanged&&followChat)chat.scrollTop=chat.scrollHeight;
  const running=runs.find(r=>r.status==='running'),latest=runs[0];
  $('run').disabled=Boolean(running)||sending||!state.apiConfigured;
  $('run').innerHTML=running?'Агент работает…':`${dialogueActive?'Отправить':'Составить план'} <span aria-hidden="true">↗</span>`;
  $('seed').disabled=Boolean(running)||labBusy;
  $('calendar-date').textContent=formatDate(date);
  const fixed=day.events.filter(e=>e.kind==='fixed').reduce((n,e)=>n+minute(e.end)-minute(e.start),0);
  const planned=day.events.filter(e=>e.kind==='task').reduce((n,e)=>n+minute(e.end)-minute(e.start),0);
  const total=day.tasks.reduce((n,t)=>n+t.duration,0),free=minute(day.end)-minute(day.start)-fixed;
  const stat=(label,value,detail)=>`<div class="stat"><label>${label}</label><div class="stat-value"><strong>${value}</strong><span>${detail}</span></div></div>`;
  html('stats',stat('Доступно для задач',`${Math.floor(free/60)} ч${free%60?' '+free%60+' м':''}`,'без встреч')+stat('Нагрузка задач',`${Math.floor(total/60)} ч${total%60?' '+total%60+' м':''}`,total>free?`на ${total-free} мин больше доступного`:taskCount(day.tasks.length))+stat('В календаре',`${planned} мин`,taskCount(day.events.filter(e=>e.kind==='task').length))+stat('Свободно в плане',`${Math.max(0,free-planned)} мин`,'09:00 — 18:00'));
  const hasUrgent=day.tasks.some(t=>t.title==='Срочный расчёт'),hasCorrections=day.tasks.some(t=>t.title==='Правки заказчика');
  $('urgent').disabled=hasUrgent||labBusy||Boolean(running);
  $('urgent').textContent=hasUrgent?'✓ Срочный расчёт добавлен':'+ Срочный расчёт · 60 мин';
  $('overload').disabled=hasCorrections||labBusy||Boolean(running);
  $('overload').textContent=hasCorrections?'✓ Правки заказчика добавлены':'+ Правки заказчика · 60 мин';
  $('small-limit').disabled=state.maxSteps===1||labBusy||Boolean(running);
  $('small-limit').textContent=state.maxSteps===1?'✓ Лимит: 1 обращение':'Установить лимит 1';
  $('check-lab').disabled=Boolean(running)||sending||labBusy||!state.apiConfigured;
  const readyProposal=proposals.find(p=>p.status==='pending'&&p.sourceHash===state.dayHash);
  let nextStep=hasUrgent&&hasCorrections?'Обе учебные задачи добавлены. Нажмите «Проверить задачи агентом»: он покажет, что не помещается, и предложит решение.':hasUrgent?'Срочная задача добавлена. Нажмите «Проверить задачи агентом», чтобы увидеть обновлённое расписание и причины переносов.':hasCorrections?'Правки заказчика уже добавлены. Для проверки перегрузки добавьте также «Срочный расчёт», затем запустите проверку задач агентом.':'Для проверки перегрузки сначала сохраните исходный план, затем добавьте обе учебные задачи и нажмите «Проверить задачи агентом».';
  if(state.maxSteps===1)nextStep='Включён маленький лимит. Нажмите «Проверить задачи агентом»: анализ должен остановиться по лимиту, оставив календарь без изменений.';
  if(readyProposal&&state.maxSteps!==1)nextStep=`Предложение уже готово. Неразмещённых задач: ${readyProposal.plan.unplaced.length}. Рассмотрите изменения и подтвердите или отклоните их.`;
  if(running)nextStep='Агент проверяет актуальные задачи. Дождитесь ответа; изменения календаря будут предложены для вашего подтверждения.';
  $('lab-feedback').classList.toggle('error',labError);
  html('lab-feedback',`<strong>Нагрузка дня: ${total} мин · доступно ${free} мин${total>free?` · перегрузка ${total-free} мин`:''}</strong>${labMessage||state.labActivity?.text?`<p>${esc(labMessage||state.labActivity.text)}</p>`:''}<p>${esc(nextStep)}</p>${readyProposal?'<a href="#proposal">Открыть предложение ↓</a>':''}`);
  html('tasks',day.tasks.map((t,i)=>`<button class="task" data-edit="${esc(t.id)}" aria-label="Изменить задачу: ${esc(t.title)}"><span class="task-index">${String(i+1).padStart(2,'0')}</span><span class="task-info"><strong class="task-title">${esc(t.title)}</strong><span class="task-meta"><span>${t.duration} мин</span><span>до ${esc(t.deadline)}</span></span><span class="priority ${esc(t.priority)}">${priorities[t.priority]}</span></span></button>`).join('')||'<div class="empty">День начинается с чистого листа.<br>Добавьте задачи или загрузите учебные данные.</div>');
  const events=[...day.events].sort((a,b)=>minute(a.start)-minute(b.start));let cursor=minute(day.start),calendar='';
  const row=(start,end,title,kind)=>`<div class="calendar-row"><span class="time-label">${esc(start)}<small>${esc(end)}</small></span><div class="event ${kind}"><strong>${esc(title)}</strong>${kind==='free'?'':`<small>${kind==='planned'?'Запланировано агентом':'⌑ Фиксированное событие'}</small>`}</div></div>`;
  for(const e of events){if(minute(e.start)>cursor)calendar+=row(hhmm(cursor),e.start,`Свободно · ${minute(e.start)-cursor} мин`,'free');calendar+=row(e.start,e.end,e.title,e.kind==='task'?'planned':'fixed');cursor=Math.max(cursor,minute(e.end));}
  if(cursor<minute(day.end))calendar+=row(hhmm(cursor),day.end,`Свободно · ${minute(day.end)-cursor} мин`,'free');html('calendar',calendar);
  html('run-status',(state.needsReview?'<div class="run-status limit">Задачи или события обновились. Сохранённый календарь требует повторной проверки.</div>':'')+(latest&&(!dialogueActive||['running','error','limit'].includes(latest.status))?`<div class="run-status ${esc(latest.status)}">${running?'<span class="spinner" aria-hidden="true"></span>':''}<div><strong>${statuses[latest.status]||esc(latest.status)}</strong><p>${esc(latest.status==='proposed'?'Предложение проверено и ожидает вашего решения. Все действия доступны в журнале.':latest.message)}</p><small>${latest.steps}/${latest.maxSteps} обращений · ${clock(latest.startedAt)} · ${latest.trigger==='schedule'?'по расписанию':'по поручению'}</small></div></div>`:!latest?'<div class="empty">Задайте цель — агент сам прочитает задачи,<br>проверит календарь и предложит план.</div>':''));
  const p=proposals[0];
  if(p&&['pending','applied','stale','rejected'].includes(p.status)){
    const heading={pending:'Предложение готово',applied:'План сохранён',stale:'Данные изменились',rejected:'Предложение отклонено'}[p.status];
    const decision=p.status==='pending'?`<div class="proposal-actions"><button class="button danger" id="reject" ${running?'disabled':''}>Отклонить</button><button class="button primary" id="approve" ${running?'disabled':''}>${p.plan.unplaced.length?'Подтвердить доступную часть':'Подтвердить план'} <span aria-hidden="true">✓</span></button></div>`:'';
    const note=p.status==='pending'?(p.plan.unplaced.length?'Неразмещённые задачи останутся в списке с прежними сроками.':'Календарь пока не изменён. Будут сохранены только указанные выше интервалы.'):p.status==='applied'?(p.verification?.ok?'✓ Календарь повторно прочитан. Запись совпадает с планом, дублей нет.':'Проверяем результат записи…'):p.status==='stale'?'Данные изменились. Запустите повторный анализ перед сохранением.':'Предложение отклонено. Календарь остался без изменений.';
    html('proposal',`<div class="proposal-heading"><div><p class="eyebrow">${p.status==='applied'?'Подтверждено вами':'Сначала ваше решение'}</p><h2>${heading}</h2></div><span class="pill">${taskCount(p.changes.length)} в плане</span></div><p class="proposal-summary">${esc(p.plan.summary)}</p><div class="changes">${p.changes.map(c=>`<article class="change ${c.type==='unplaced'?'unplaced':''}"><div class="change-header"><strong>${esc(c.title)}</strong><span class="change-tag">${{same:'Без изменений',move:'Перенос',add:'Добавить',unplaced:'Не помещается'}[c.type]}</span></div><div class="change-times"><span class="before">${esc(c.before)}</span><span aria-hidden="true">→</span><span class="after">${esc(c.after)}</span></div><p class="change-reason">${esc(c.reason)}</p></article>`).join('')}</div>${p.plan.alternatives.length?`<ul class="alternatives">${p.plan.alternatives.map(a=>`<li>${esc(a)}</li>`).join('')}</ul>`:''}<div class="proposal-footer"><details class="validation"><summary>✓ Кодовая проверка пройдена · ${p.validation.checks.length} условий</summary><ul>${p.validation.checks.map(c=>`<li>${esc(c)}</li>`).join('')}</ul></details>${decision}</div><p class="${p.status==='applied'?'applied-note':'safety-note'}">${esc(note)}</p>`);
  }else html('proposal','');
  const activeJob=schedules.find(j=>['pending','running'].includes(j.status));
  $('schedule-minute').disabled=Boolean(activeJob);$('schedule-form').querySelector('button').disabled=Boolean(activeJob);
  html('schedules',schedules.slice(0,3).map(j=>`<div class="scheduled"><strong>${esc(statuses[j.status]||j.status)}</strong> · ${formatDate(j.at.slice(0,10))}, ${clock(j.at)}<small>${j.status==='pending'?`Один запуск${Date.parse(j.at)>Date.now()?` · примерно через ${Math.max(1,Math.ceil((Date.parse(j.at)-Date.now())/1000))} с`:''}. Изменения потребуют подтверждения.`:j.status==='running'?'Агент выполняет проверку.':j.message?esc(j.message):'Результат сохранён в истории запусков.'}</small>${j.status==='pending'?`<button data-cancel="${esc(j.id)}">Отменить проверку</button>`:''}</div>`).join(''));
  if(followLatest||!runs.some(r=>r.id===selectedRun))selectedRun=runs[0]?.id;
  html('history',runs.map((r,i)=>`<option value="${esc(r.id)}">${i===0?'Последний · ':''}${clock(r.startedAt)} · ${statuses[r.status]||r.status}${r.trigger==='schedule'?' · авто':''}</option>`).join('')||'<option>Запусков пока нет</option>');
  if(selectedRun)$('history').value=selectedRun;
  const run=runs.find(r=>r.id===selectedRun);
  html('log',run?run.log.map(entry=>{
    const title=entry.type==='tool'?`${tools[entry.name]||entry.name}${entry.result?.ok===false?' · требует внимания':''}`:entry.type==='model'?'Обращение к модели':entry.type==='usage'?'Использование токенов':entry.type==='error'?'Ошибка':'Ответ агента';
    const message=entry.type==='tool'?(entry.result?.message||entry.result?.error||`${entry.name} · результат получен`):entry.type==='usage'?`Вход: ${entry.inputTokens} · выход: ${entry.outputTokens}`:entry.message;
    return `<div class="log-entry ${entry.type==='error'?'log-error':''}"><span class="log-time">${clock(entry.at)}</span><div class="log-body"><strong>${esc(title)}</strong><p>${esc(message)}</p>${entry.type==='tool'?`<details><summary>Аргументы и результат · ${esc(entry.name)}</summary><pre>${esc(JSON.stringify({arguments:entry.args,result:entry.result},null,2))}</pre></details>`:''}</div></div>`;
  }).join('')||'<div class="empty">Агент начинает работу…</div>':'<div class="empty">Здесь появятся обращения к модели,<br>вызовы инструментов и результаты проверок.</div>');
}
async function action(fn){try{await fn();await refresh();}catch(e){notice(e.message,true);htmlCache.delete('proposal');await refresh();}}
$('goal').addEventListener('input',()=>{goalInitialized=true;});
$('conversation').addEventListener('scroll',()=>{const c=$('conversation');chatPinned=c.scrollHeight-c.scrollTop-c.clientHeight<48;});
new ResizeObserver(()=>{const c=$('conversation');if(chatPinned&&!c.hidden)c.scrollTop=c.scrollHeight;}).observe($('conversation'));
$('goal').addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();$('run').click();}});
$('date').addEventListener('change',()=>{date=$('date').value;sessionStorage.setItem('focus-date',date);selectedRun=null;followLatest=true;labMessage='';labError=false;refresh();});
$('show-task').addEventListener('click',()=>{$('task-form').hidden=!$('task-form').hidden;$('show-task').setAttribute('aria-expanded',!$('task-form').hidden);if(!$('task-form').hidden)$('task-form').elements.title.focus();});
$('task-form').addEventListener('submit',e=>{e.preventDefault();action(async()=>{const f=e.currentTarget,d=Object.fromEntries(new FormData(f));await api('/api/task',{...d,duration:Number(d.duration)});f.reset();f.hidden=true;$('show-task').setAttribute('aria-expanded','false');notice('Задача добавлена. Агент увидит её при следующем анализе.');});});
$('event-form').addEventListener('submit',e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.currentTarget));action(async()=>{await api('/api/event',body);e.target.closest('details').open=false;notice('Фиксированное событие добавлено.');});});
$('tasks').addEventListener('click',e=>{const b=e.target.closest('[data-edit]');if(!b)return;const t=state.day.tasks.find(t=>t.id===b.dataset.edit);for(const key of ['id','title','duration','priority','deadline'])$('edit-form').elements[key].value=t[key];$('edit-dialog').showModal();});
$('close-edit').addEventListener('click',()=>$('edit-dialog').close());
$('edit-form').addEventListener('submit',e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.currentTarget));action(async()=>{await api('/api/task/update',{...body,duration:Number(body.duration)});$('edit-dialog').close();notice('Задача обновлена. Перепроверьте план.');});});
async function sendGoal(override){if(sending)return;return action(async()=>{const goal=String(override??$('goal').value).trim();if(!goal){$('goal').focus();throw new Error('Введите поручение для агента.');}sending=true;$('run').disabled=true;try{const limit=Number($('limit').value);await api('/api/settings',{maxSteps:limit});await api('/api/run',{goal});if(dialogueActive&&$('goal').value.trim()===goal)$('goal').value='';selectedRun=null;followLatest=true;if(!dialogueActive)notice('Агент запущен. Ход работы появится в журнале.');}finally{sending=false;}});}
$('run').addEventListener('click',()=>sendGoal());
$('proposal').addEventListener('click',e=>{const button=e.target.closest('button');if(!button)return;const p=state.proposals[0];if(button.id==='approve'||button.id==='reject'){button.disabled=true;action(async()=>{const r=await api(button.id==='approve'?'/api/approve':'/api/reject',{proposalId:p.id});notice(r.message||'Готово.',!r.ok);});}});
$('history').addEventListener('change',()=>{selectedRun=$('history').value;followLatest=selectedRun===state.runs[0]?.id;render();});
async function labAction(fn){if(!state||labBusy)return;labBusy=true;labError=false;render();try{const result=await fn();labMessage=result.message||'Учебные данные обновлены.';notice(labMessage);}catch(e){labMessage=e.message;labError=true;notice(e.message,true);}finally{labBusy=false;await refresh();render();}}
$('seed').addEventListener('click',()=>labAction(async()=>{const result=await api('/api/seed',{});await api('/api/settings',{maxSteps:10});return {...result,message:'Исходные данные восстановлены: 4 задачи, 3 фиксированных события. Лимит: 10 обращений. Теперь можно составить первый план.'};}));
$('urgent').addEventListener('click',()=>labAction(()=>api('/api/lab/task',{scenario:'urgent'})));
$('overload').addEventListener('click',()=>labAction(()=>api('/api/lab/task',{scenario:'overload'})));
$('small-limit').addEventListener('click',()=>labAction(()=>api('/api/settings',{maxSteps:1,announce:true})));
$('check-lab').addEventListener('click',async()=>{if(!dialogueActive)$('goal').value=state.defaultGoal;await sendGoal(state.defaultGoal);document.querySelector('.agent-panel').scrollIntoView({block:'start'});});
$('lab-toggle').addEventListener('click',()=>{$('lab').hidden=!$('lab').hidden;$('lab-toggle').setAttribute('aria-expanded',!$('lab').hidden);$('lab-chevron').textContent=$('lab').hidden?'+':'−';});
$('schedule-at').value=localInput(new Date(Date.now()+60000));
async function schedule(at){await api('/api/schedule',{at});notice(state.storage==='Supabase PostgreSQL'?'Однократная проверка назначена. Облачный запуск произойдёт автоматически.':'Однократная проверка назначена. Оставьте приложение и сервер включёнными.');}
$('schedule-form').addEventListener('submit',e=>{e.preventDefault();action(()=>schedule(new Date($('schedule-at').value+':00+03:00').toISOString()));});
$('schedule-minute').addEventListener('click',()=>action(()=>schedule(new Date(Date.now()+60000).toISOString())));
$('schedules').addEventListener('click',e=>{const b=e.target.closest('[data-cancel]');if(b)action(async()=>{await api('/api/schedule/cancel',{id:b.dataset.cancel});notice('Проверка отменена.');});});
const scenarios=[
  ['Обычное планирование','Восстановите данные → составьте план → проверьте интервалы → подтвердите. Дождитесь сообщения о повторном чтении календаря.'],
  ['Отказ пользователя','Восстановите данные → составьте план → отклоните предложение. В календаре должны остаться только три фиксированных события.'],
  ['Новая срочная задача','Восстановите данные и сохраните первый план. Добавьте «Срочный расчёт», затем нажмите «Проверить задачи агентом». Посмотрите «было → предлагается» и подтвердите.'],
  ['Перегрузка дня','Восстановите данные и сохраните первый план. Добавьте обе задачи кнопками ниже, затем нажмите «Проверить задачи агентом». Агент покажет, что не помещается, и предложит решение.'],
  ['Запуск по расписанию','Восстановите данные и сохраните первый план. Назначьте проверку через минуту, затем добавьте «Срочный расчёт». Дождитесь автоматического анализа и подтвердите предложение.'],
  ['Маленький лимит','Восстановите данные → установите лимит 1 → нажмите «Проверить задачи агентом». Он остановится с незавершённым результатом; календарь останется без изменений.'],
];
html('lab-cards',scenarios.map(([title,text],i)=>`<article class="lab-card"><small>ПРОВЕРКА / 0${i+1}</small><h3>${title}</h3><p>${text}</p></article>`).join(''));
refresh();setInterval(refresh,1500);
