import { createHash, randomUUID } from 'node:crypto';

export const ZONE = 'Europe/Moscow';
export const MODEL = 'gpt-6-luna';
export const EFFORT = 'xhigh';
export const id = () => randomUUID();
export const minute = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? '') ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : NaN;
export const time = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
export const overlap = (a, b) => minute(a.start) < minute(b.end) && minute(b.start) < minute(a.end);
export function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}
export function suggestedDate() {
  const d = new Date(Date.now() + 3 * 86400000);
  return d.toLocaleDateString('sv-SE', { timeZone: ZONE });
}
export function seed(date) {
  return {
    date, start: '09:00', end: '18:00',
    tasks: [
      { id: id(), title: 'Подготовить отчёт', duration: 90, priority: 'high', deadline: '13:00' },
      { id: id(), title: 'Подготовить презентацию', duration: 120, priority: 'high', deadline: '18:00' },
      { id: id(), title: 'Ответить на письма', duration: 30, priority: 'medium', deadline: '18:00' },
      { id: id(), title: 'Обновить инструкцию', duration: 60, priority: 'low', deadline: '18:00' },
    ],
    events: [
      { id: id(), title: 'Встреча с командой', start: '10:00', end: '11:00', kind: 'fixed' },
      { id: id(), title: 'Обед', start: '13:00', end: '14:00', kind: 'fixed' },
      { id: id(), title: 'Встреча с клиентом', start: '14:00', end: '15:00', kind: 'fixed' },
    ],
  };
}
export function fingerprint(day) {
  // PostgreSQL jsonb may reorder object keys without changing any data.
  // Preserve array order, but make object serialization deterministic.
  const canonical = value => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
      : value;
  return createHash('sha256').update(JSON.stringify(canonical(day))).digest('hex');
}
export function freeWindows(day) {
  const fixed = day.events.filter(e => e.kind === 'fixed').sort((a, b) => minute(a.start) - minute(b.start));
  let cursor = minute(day.start);
  const windows = [];
  for (const e of fixed) {
    const s = Math.max(minute(day.start), minute(e.start)), end = Math.min(minute(day.end), minute(e.end));
    if (s > cursor) windows.push([cursor, s]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < minute(day.end)) windows.push([cursor, minute(day.end)]);
  return windows;
}

// Exhaustive subset/order search over left-aligned continuous intervals. At most
// 12 tasks; a bounded search reports whether the optimum was proven.
export function solve(day) {
  const tasks = [...day.tasks].sort((a,b) => ({high:0,medium:1,low:2}[a.priority] - {high:0,medium:1,low:2}[b.priority]) || minute(a.deadline)-minute(b.deadline));
  const windows = freeWindows(day), old = new Map(day.events.filter(e=>e.kind==='task').map(e=>[e.taskId,e]));
  let best = { score: -1, stable: -1, placements: [] }, nodes = 0, exhausted = false;
  const memo = new Map();
  const scoreOf = t => ({ high: 10000, medium: 100, low: 1 }[t.priority]);
  function walk(mask, wi, cursor, placements, score, stable) {
    if (++nodes > 250000) { exhausted = true; return; }
    if (score > best.score || (score === best.score && stable > best.stable)) best = {score, stable, placements: [...placements]};
    if (wi >= windows.length) return;
    const key = `${mask}:${wi}:${cursor}`;
    if ((memo.get(key) ?? -1) >= stable) return;
    memo.set(key, stable);
    for (let i=0; i<tasks.length; i++) {
      if (mask & (1<<i)) continue;
      const t=tasks[i], previous=old.get(t.id);
      const starts = [...new Set([cursor, previous ? minute(previous.start) : cursor])];
      for (const start of starts) {
        const end=start+t.duration;
        if (start < cursor || end > windows[wi][1] || end > minute(t.deadline)) continue;
        const same=previous?.start===time(start) && previous?.end===time(end);
        walk(mask|(1<<i),wi,end,[...placements,{taskId:t.id,start:time(start),end:time(end),reason:same?'Сохранено прежнее время.':'Непрерывный интервал с учётом срока и приоритета.'}],score+scoreOf(t),stable+Number(same));
      }
    }
    if (wi+1 < windows.length) walk(mask,wi+1,windows[wi+1][0],placements,score,stable);
  }
  walk(0,0,windows[0]?.[0] ?? 0,[],0,0);
  const placed = new Set(best.placements.map(p=>p.taskId));
  const unplaced = tasks.filter(t=>!placed.has(t.id)).map(t=>({taskId:t.id,reason:exhausted?'Поиск достиг лимита. Задача пока не размещена; невозможность размещения не доказана.':`Нет непрерывного окна ${t.duration} мин до ${t.deadline} при сохранении более приоритетных задач и фиксированных событий.`}));
  return { placements: best.placements, unplaced, summary: unplaced.length ? (exhausted?'Поиск достиг лимита; не все варианты проверены. Показан лучший найденный план, невозможность размещения остатка не доказана.':'Все задачи разместить не удалось. Требуется ваше решение по оставшимся задачам.') : 'Все задачи размещены с соблюдением ограничений.', alternatives: unplaced.length ? (exhausted?['Провести дополнительный поиск или уточнить приоритеты с пользователем.']:['Согласовать перенос части задач на другой день.', 'Попросить помощь коллеги. Сроки и длительности здесь не изменены.']) : [], searchComplete: !exhausted, nodes };
}

export function validatePlan(day, plan) {
  const errors = [], checks = [];
  if (!plan || !Array.isArray(plan.placements) || !Array.isArray(plan.unplaced)) return {ok:false,errors:['Ожидаются placements и unplaced.'],checks:[]};
  const byId = new Map(day.tasks.map(t=>[t.id,t])), seen = new Set();
  for (const p of plan.placements) {
    const t = byId.get(p.taskId);
    if (!t) { errors.push('Неизвестная задача в плане.'); continue; }
    if (seen.has(t.id)) errors.push(`Задача повторяется: ${t.title}`);
    seen.add(t.id);
    const start=minute(p.start), end=minute(p.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end<=start) errors.push(`Некорректный интервал: ${t.title}`);
    if (end-start!==t.duration) errors.push(`Изменена длительность: ${t.title}`);
    if (start<minute(day.start) || end>minute(day.end)) errors.push(`Выход за рабочие часы: ${t.title}`);
    if (end>minute(t.deadline)) errors.push(`Нарушен срок: ${t.title}`);
    if (day.events.some(e=>e.kind==='fixed' && overlap(p,e))) errors.push(`Пересечение с фиксированным событием: ${t.title}`);
    if (!p.reason?.trim()) errors.push(`Не указана причина размещения: ${t.title}`);
  }
  for (let i=0;i<plan.placements.length;i++) for(let j=i+1;j<plan.placements.length;j++) if(overlap(plan.placements[i],plan.placements[j])) errors.push('Пересечение задач друг с другом.');
  for (const u of plan.unplaced) {
    if (!byId.has(u.taskId) || seen.has(u.taskId)) errors.push('Неизвестная или повторная неразмещённая задача.');
    seen.add(u.taskId);
    if (!u.reason?.trim()) errors.push('Нужна причина для неразмещённой задачи.');
  }
  for (const t of day.tasks) if(!seen.has(t.id)) errors.push(`Задача скрыта из плана: ${t.title}`);
  if (plan.unplaced.length && !plan.alternatives?.length) errors.push('Для неразмещённых задач предложите варианты решения.');
  // Compare priority counts against a code-generated feasible candidate. A low
  // priority task may not replace an available high priority task silently.
  const candidate = solve(day);
  const rank = placements => ['high','medium','low'].map(priority => placements.filter(p=>byId.get(p.taskId)?.priority===priority).length);
  const actual=rank(plan.placements), possible=rank(candidate.placements);
  for (let i=0;i<3;i++) {
    if(actual[i]>possible[i]) break;
    if(actual[i]<possible[i]) { errors.push('Можно разместить больше задач с учётом приоритетов. Пересмотрите план с помощью find_schedule.'); break; }
  }
  checks.push('Пересечений нет','Длительности сохранены','Рабочие часы соблюдены','Сроки соблюдены; остаток явно показан','Фиксированные события защищены','Все задачи учтены','Приоритеты проверены');
  return {ok:errors.length===0,errors:[...new Set(errors)],checks:errors.length?[]:checks};
}

export function changes(day, plan) {
  return day.tasks.map(t=>{
    const old=day.events.find(e=>e.kind==='task'&&e.taskId===t.id), next=plan.placements.find(p=>p.taskId===t.id);
    return { taskId:t.id, title:t.title, before:old?`${old.start}–${old.end}`:'Не запланировано', after:next?`${next.start}–${next.end}`:'Не помещается', type:next?(old?(old.start===next.start&&old.end===next.end?'same':'move'):'add'):'unplaced', reason:next?.reason||plan.unplaced.find(u=>u.taskId===t.id)?.reason||'' };
  });
}

export function taskInput(body) {
  const title=String(body.title??'').trim();
  if(!title || title.length>180) throw new Error('Название задачи: от 1 до 180 символов.');
  if(!Number.isInteger(body.duration)||body.duration<5||body.duration>540||body.duration%5!==0) throw new Error('Длительность: от 5 до 540 минут, кратно пяти.');
  if(!['high','medium','low'].includes(body.priority)) throw new Error('Выберите приоритет.');
  if(!Number.isFinite(minute(body.deadline))) throw new Error('Некорректное время срока.');
  return {id:id(),title,duration:body.duration,priority:body.priority,deadline:body.deadline};
}
