// schema-sync.js — 【保護區】資料結構、遷移、防空白覆蓋與 Firebase 同步
// 一般功能迭代（UI、排程、延續）原則上禁止修改本檔案

import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyCRcKqMdbjaE55jusYf0UmDxf8OjcrBVGQ",
  authDomain: "daily-flow-sync-4677d.firebaseapp.com",
  projectId: "daily-flow-sync-4677d",
  storageBucket: "daily-flow-sync-4677d.firebasestorage.app",
  messagingSenderId: "248697464349",
  appId: "1:248697464349:web:f6cfc370904658069248f4",
  measurementId: "G-0EB03BCQ96"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
setPersistence(auth, browserLocalPersistence).catch(() => {});

export const STORAGE_KEY = 'daily_flow_v3_data';
export const LEGACY_KEYS = ['daily_flow_main_v1'];
export const SNAPSHOT_KEY = 'daily_flow_safety_snapshot';

export const todayStr = () => {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now - offset).toISOString().slice(0, 10);
};

export const defaultData = () => ({
  theme: 'light',
  autoCarryoverEnabled: true,
  disciplines: [
    { id: 'd1', text: '21:30 準備睡覺' },
    { id: 'd2', text: '07:00 起床' }
  ],
  reminders: [
    { id: 'r1', time: '21:30', text: '準備睡覺，放下螢幕' }
  ],
  routines: [],
  days: {},
  goals: [],
  dismissedScheduleKeys: [],
  dismissedCarryoverKeys: [],
  updatedAt: 0
});

export function recalcGoalProgressFromMilestones(goal) {
  const list = goal.milestones || [];
  if (!list.length) return;
  const doneCount = list.filter(m => m.done).length;
  goal.progress = Math.round((doneCount / list.length) * 100);
}

// 向下相容遷移：補齊 planNote、延續開關、黑名單、軟轉移欄位與排程結構
export function migrateData(raw) {
  const base = defaultData();
  if (!raw || typeof raw !== 'object') return base;

  const theme = raw.theme === 'dark' ? 'dark' : 'light';
  const autoCarryoverEnabled = raw.autoCarryoverEnabled !== false;

  const disciplines = Array.isArray(raw.disciplines)
    ? raw.disciplines
        .map((d, idx) => {
          if (typeof d === 'string') return { id: `d_${idx}`, text: d.trim() };
          if (d && typeof d.text === 'string') return { id: d.id || `d_${idx}`, text: d.text.trim() };
          return null;
        })
        .filter(d => d && d.text)
    : base.disciplines;

  const reminders = Array.isArray(raw.reminders)
    ? raw.reminders
        .filter(r => r && r.time && r.text)
        .map((r, idx) => ({ id: r.id || `r_${idx}`, time: String(r.time), text: String(r.text) }))
    : base.reminders;

  const routines = Array.isArray(raw.routines)
    ? raw.routines
        .filter(rt => rt && (rt.title || rt.text))
        .map((rt, idx) => ({ id: rt.id || `rt_${idx}`, title: String(rt.title || rt.text).trim() }))
    : [];

  const days = {};
  if (raw.days && typeof raw.days === 'object') {
    Object.entries(raw.days).forEach(([dateKey, dVal]) => {
      if (!dVal || typeof dVal !== 'object') return;
      const rawTodos = Array.isArray(dVal.todos) ? dVal.todos : Array.isArray(dVal.tasks) ? dVal.tasks : [];
      const todos = rawTodos
        .filter(t => t && (t.title || t.text))
        .map((t, idx) => ({
          id: t.id || `td_${dateKey}_${idx}`,
          title: String(t.title || t.text).trim(),
          category: t.category || '一般',
          priority: t.priority || '中',
          goalId: t.goalId || null,
          done: Boolean(t.done ?? t.completed),
          completedAt: t.completedAt || null,
          scheduleMeta: t.scheduleMeta || null,
          carriedFrom: t.carriedFrom || null,
          movedTo: t.movedTo || null
        }));

      let routinesDone = [];
      if (Array.isArray(dVal.routinesDone)) routinesDone = dVal.routinesDone.map(String);
      else if (dVal.routineDone && typeof dVal.routineDone === 'object') {
        routinesDone = Object.entries(dVal.routineDone).filter(([, v]) => Boolean(v)).map(([k]) => String(k));
      }

      const jRaw = dVal.journal && typeof dVal.journal === 'object' ? dVal.journal : {};
      const tagsStr = Array.isArray(jRaw.tags) ? jRaw.tags.filter(Boolean).join(', ') : String(jRaw.tags || '');

      days[dateKey] = {
        todos,
        routinesDone,
        journal: {
          highlights: String(jRaw.highlights || ''),
          insights: String(jRaw.insights || jRaw.free || ''),
          review: String(jRaw.review || jRaw.reflection || ''),
          tomorrow: String(jRaw.tomorrow || ''),
          tags: tagsStr
        }
      };
    });
  }

  const goals = Array.isArray(raw.goals)
    ? raw.goals
        .filter(g => g && (g.title || g.name))
        .map((g, idx) => {
          const rawProgress = g.progress !== undefined ? Number(g.progress) : g.currentValue !== undefined ? Number(g.currentValue) : 0;
          const milestones = Array.isArray(g.milestones)
            ? g.milestones
                .filter(m => m && (m.text || m.title))
                .map((m, mIdx) => ({
                  id: m.id || `ms_${idx}_${mIdx}`,
                  text: String(m.text || m.title).trim(),
                  dueDate: String(m.dueDate || '').trim(),
                  done: Boolean(m.done)
                }))
            : [];
          const schedules = Array.isArray(g.schedules)
            ? g.schedules
                .filter(s => s && s.title)
                .map((s, sIdx) => ({
                  id: s.id || `sc_${idx}_${sIdx}`,
                  title: String(s.title).trim(),
                  type: ['weekly', 'interval', 'monthly'].includes(s.type) ? s.type : 'weekly',
                  startDate: String(s.startDate || todayStr()),
                  weekdays: Array.isArray(s.weekdays) ? s.weekdays.map(Number) : [6],
                  intervalDays: Math.max(1, Number(s.intervalDays || 7)),
                  monthDay: Math.max(1, Math.min(31, Number(s.monthDay || 1))),
                  category: String(s.category || '運動'),
                  mode: s.mode === 'catchup' ? 'catchup' : 'exact',
                  enabled: s.enabled !== false
                }))
            : [];
          const goalObj = {
            id: g.id || `g_${idx}`,
            year: Number(g.year || new Date().getFullYear()),
            title: String(g.title || g.name).trim(),
            category: String(g.category || '個人成長'),
            progress: Number.isFinite(rawProgress) ? Math.max(0, Math.min(100, rawProgress)) : 0,
            strategy: String(g.strategy || g.plan || ''),
            planNote: String(g.planNote || ''),
            milestones,
            schedules
          };
          if (goalObj.milestones.length > 0) recalcGoalProgressFromMilestones(goalObj);
          return goalObj;
        })
    : [];

  return {
    theme,
    autoCarryoverEnabled,
    disciplines,
    reminders,
    routines,
    days,
    goals,
    dismissedScheduleKeys: Array.isArray(raw.dismissedScheduleKeys) ? raw.dismissedScheduleKeys.map(String) : [],
    dismissedCarryoverKeys: Array.isArray(raw.dismissedCarryoverKeys) ? raw.dismissedCarryoverKeys.map(String) : [],
    updatedAt: Number(raw.updatedAt) || 0
  };
}

// 防空白覆蓋判斷：避免空資料洗掉雲端既有內容
export function hasMeaningfulContent(data) {
  if (!data || typeof data !== 'object') return false;
  if (Array.isArray(data.routines) && data.routines.length > 0) return true;
  if (Array.isArray(data.goals) && data.goals.length > 0) return true;
  return Object.values(data.days || {}).some(d => {
    if (!d) return false;
    if (Array.isArray(d.todos) && d.todos.length > 0) return true;
    if (Array.isArray(d.routinesDone) && d.routinesDone.length > 0) return true;
    const j = d.journal || {};
    return [j.highlights, j.insights, j.review, j.tomorrow, j.tags].some(v => String(v || '').trim() !== '');
  });
}

export function loadLocalData() {
  try {
    const currentRaw = localStorage.getItem(STORAGE_KEY);
    if (currentRaw) return migrateData(JSON.parse(currentRaw));
    for (const legacyKey of LEGACY_KEYS) {
      const legacyRaw = localStorage.getItem(legacyKey);
      if (legacyRaw) {
        const migrated = migrateData(JSON.parse(legacyRaw));
        migrated.updatedAt = migrated.updatedAt || Date.now();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
        return migrated;
      }
    }
    return defaultData();
  } catch {
    return defaultData();
  }
}

export function saveLocalData(state) {
  state.updatedAt = Date.now();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export async function pushStateToCloud(user, state) {
  if (!user || !hasMeaningfulContent(state)) return { skipped: true };
  await setDoc(doc(db, 'users', user.uid, 'data', 'main'), state, { merge: true });
  return { ok: true };
}

export async function pullStateFromCloud(user, localState) {
  if (!user) return localState;
  const docRef = doc(db, 'users', user.uid, 'data', 'main');
  const snap = await getDoc(docRef);
  const localHasData = hasMeaningfulContent(localState);

  if (snap.exists()) {
    const cloudMigrated = migrateData(snap.data());
    const cloudHasData = hasMeaningfulContent(cloudMigrated);
    if (cloudHasData && !localHasData) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cloudMigrated));
      return cloudMigrated;
    } else if (cloudHasData && localHasData) {
      if ((cloudMigrated.updatedAt || 0) > (localState.updatedAt || 0)) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cloudMigrated));
        return cloudMigrated;
      } else {
        saveLocalData(localState);
        await setDoc(docRef, localState, { merge: true });
        return localState;
      }
    } else if (!cloudHasData && localHasData) {
      saveLocalData(localState);
      await setDoc(docRef, localState, { merge: true });
      return localState;
    }
  } else if (localHasData) {
    saveLocalData(localState);
    await setDoc(docRef, localState, { merge: true });
  }
  return localState;
}

export {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut
};
