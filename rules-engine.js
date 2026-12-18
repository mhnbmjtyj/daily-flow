// rules-engine.js — 純規則引擎：週期排程命中、去重、軟轉移、黑名單與逾期提醒
// 不直接操作 DOM 或 Firebase，方便隔離測試與安全迭代

import { todayStr } from './schema-sync.js';

export function parseDateLocal(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function formatDateLocal(dt) {
  const off = dt.getTimezoneOffset() * 60000;
  return new Date(dt - off).toISOString().slice(0, 10);
}

export function getIsoWeekKey(dateKey) {
  const dt = parseDateLocal(dateKey);
  const target = new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function ensureDay(state, dateKey) {
  if (!state.days[dateKey]) {
    state.days[dateKey] = {
      todos: [],
      routinesDone: [],
      journal: { highlights: '', insights: '', review: '', tomorrow: '', tags: '' }
    };
  }
  return state.days[dateKey];
}

export function evaluateScheduleOnDate(sched, dateKey) {
  if (!sched?.enabled || dateKey < sched.startDate) return { due: false, periodKey: '' };
  const dt = parseDateLocal(dateKey);
  const startDt = parseDateLocal(sched.startDate);

  if (sched.type === 'weekly') {
    const daysSet = new Set(sched.weekdays || [6]);
    const periodKey = `w:${getIsoWeekKey(dateKey)}`;
    return { due: daysSet.has(dt.getDay()), periodKey };
  }

  if (sched.type === 'interval') {
    const diffDays = Math.floor((dt - startDt) / 86400000);
    const step = Math.max(1, Number(sched.intervalDays || 7));
    return {
      due: diffDays >= 0 && diffDays % step === 0,
      periodKey: `i:${Math.floor(diffDays / step)}`
    };
  }

  const year = dt.getFullYear();
  const month = dt.getMonth();
  const lastDay = new Date(year, month + 1, 0).getDate();
  const targetDay = Math.min(Math.max(1, Number(sched.monthDay || 1)), lastDay);
  return {
    due: dt.getDate() === targetDay,
    periodKey: `m:${year}-${String(month + 1).padStart(2, '0')}`
  };
}

export function hasSchedulePeriodInDays(state, scheduleId, periodKey) {
  return Object.values(state.days || {}).some(d =>
    (d.todos || []).some(t => t.scheduleMeta?.scheduleId === scheduleId && t.scheduleMeta?.periodKey === periodKey)
  );
}

// 命中排程時，直接新增到當日的今日待辦（符合「沒意外就進當日待辦」的預期）
export function applyRecurringSchedulesForDate(state, dateKey) {
  const today = todayStr();
  if (dateKey > today) return false;
  let changed = false;
  const dismissed = new Set(state.dismissedScheduleKeys || []);

  (state.goals || []).forEach(goal => {
    (goal.schedules || []).forEach(sched => {
      if (!sched.enabled || dateKey < sched.startDate) return;
      const evalRes = evaluateScheduleOnDate(sched, dateKey);
      const periodKey = evalRes.periodKey;
      const dedupKey = `${sched.id}:${periodKey}`;
      if (dismissed.has(dedupKey) || hasSchedulePeriodInDays(state, sched.id, periodKey)) return;

      const shouldInsert =
        evalRes.due || (sched.type === 'weekly' && sched.mode === 'catchup' && dateKey === today);

      if (shouldInsert) {
        const day = ensureDay(state, dateKey);
        day.todos.push({
          id: 'td_sc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          title: sched.title,
          category: sched.category || '運動',
          priority: '高',
          goalId: goal.id,
          done: false,
          completedAt: null,
          scheduleMeta: { scheduleId: sched.id, periodKey, originDate: dateKey }
        });
        changed = true;
      }
    });
  });

  return changed;
}

// 一般待辦未完成自動軟轉移到隔日（前一天保留 movedTo 紀錄，不硬刪歷史）
export function applyAutoCarryoverForDate(state, dateKey, forceManual = false) {
  if (!forceManual && !state.autoCarryoverEnabled) return false;
  const prevDt = parseDateLocal(dateKey);
  prevDt.setDate(prevDt.getDate() - 1);
  const prevKey = formatDateLocal(prevDt);
  const prevDay = state.days?.[prevKey];
  if (!prevDay || !Array.isArray(prevDay.todos)) return false;

  const todayDay = ensureDay(state, dateKey);
  const dismissed = new Set(state.dismissedCarryoverKeys || []);
  let changed = false;

  prevDay.todos.forEach(t => {
    if (t.done || t.scheduleMeta || t.movedTo) return;
    const carryKey = `${prevKey}:${t.id}`;
    if (dismissed.has(carryKey)) return;
    const alreadyExists = todayDay.todos.some(td => td.carriedFrom?.key === carryKey);
    if (alreadyExists) return;

    todayDay.todos.push({
      id: 'td_co_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      title: t.title,
      category: t.category || '一般',
      priority: t.priority || '中',
      goalId: t.goalId || null,
      done: false,
      completedAt: null,
      scheduleMeta: null,
      carriedFrom: { dateKey: prevKey, todoId: t.id, key: carryKey }
    });
    t.movedTo = dateKey;
    changed = true;
  });

  return changed;
}

// 單筆手動延至隔天（軟轉移）
export function deferTodoToNextDay(state, dateKey, todo) {
  const dt = parseDateLocal(dateKey);
  dt.setDate(dt.getDate() + 1);
  const nextKey = formatDateLocal(dt);
  const nextDay = ensureDay(state, nextKey);

  nextDay.todos.push({
    id: 'td_co_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    title: todo.title,
    category: todo.category || '一般',
    priority: todo.priority || '中',
    goalId: todo.goalId || null,
    done: false,
    completedAt: null,
    scheduleMeta: null,
    carriedFrom: { dateKey, todoId: todo.id, key: `${dateKey}:${todo.id}` }
  });
  todo.movedTo = nextKey;
  return nextKey;
}

// 刪除待辦時寫入對應黑名單，避免重整或切日跳回
export function recordDismissedTodoKeys(state, todo) {
  if (!state.dismissedScheduleKeys) state.dismissedScheduleKeys = [];
  if (!state.dismissedCarryoverKeys) state.dismissedCarryoverKeys = [];

  if (todo?.scheduleMeta) {
    const key = `${todo.scheduleMeta.scheduleId}:${todo.scheduleMeta.periodKey}`;
    if (!state.dismissedScheduleKeys.includes(key)) state.dismissedScheduleKeys.push(key);
  }
  if (todo?.carriedFrom?.key && !state.dismissedCarryoverKeys.includes(todo.carriedFrom.key)) {
    state.dismissedCarryoverKeys.push(todo.carriedFrom.key);
  }
}

export function getOverdueScheduledTodos(state, beforeDateKey) {
  const items = [];
  Object.entries(state.days || {}).forEach(([dateKey, day]) => {
    if (dateKey >= beforeDateKey) return;
    (day.todos || []).forEach(t => {
      if (t.scheduleMeta && !t.done) {
        items.push({ dateKey, title: t.title, todoId: t.id });
      }
    });
  });
  return items.sort((a, b) => b.dateKey.localeCompare(a.dateKey)).slice(0, 8);
}

export function getWeekRange(dateKey) {
  const d = parseDateLocal(dateKey);
  const dayOfWeek = d.getDay();
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const start = new Date(d);
  start.setDate(d.getDate() + diffToMonday);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { start: formatDateLocal(start), end: formatDateLocal(end) };
}

export function getWeeklyCompletedTodosForGoal(state, dateKey, goalId) {
  const { start, end } = getWeekRange(dateKey);
  const results = [];
  Object.entries(state.days || {}).forEach(([k, day]) => {
    if (k >= start && k <= end) {
      (day.todos || []).forEach(t => {
        if (t.goalId === goalId && t.done) results.push({ dateKey: k, title: t.title });
      });
    }
  });
  return results;
}
