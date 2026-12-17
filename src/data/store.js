// App state held in memory, persisted to IndexedDB (or kept in memory only in demo mode).
import * as db from './db.js';
import { DEFAULT_CATEGORIES } from '../core/categories.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../core/settings.js';
import { findAutoDouble, generateDue } from '../core/recurring.js';
import { todayISO } from '../core/dates.js';
import { newId } from '../core/ids.js';

export const state = {
  ready: false,
  demo: false,
  persisted: false,
  transactions: [],
  categories: [],
  recurring: [],
  settings: { ...DEFAULT_SETTINGS },
  holdings: [],
  investFlows: [],
  valuations: [],
};

const listeners = new Set();
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit(reason) {
  for (const fn of listeners) fn(reason);
}

// Persistence layer — swapped for no-ops in demo mode so nothing touches the real database.
let persist = {
  putTx: (items) => db.putMany('transactions', items),
  putBatch: (batches) => db.putBatch(batches),
  delTx: (ids) => db.deleteMany('transactions', ids),
  putCat: (items) => db.putMany('categories', items),
  delCat: (ids) => db.deleteMany('categories', ids),
  putRec: (items) => db.putMany('recurring', items),
  delRec: (ids) => db.deleteMany('recurring', ids),
  putHold: (items) => db.putMany('holdings', items),
  delHold: (ids) => db.deleteMany('holdings', ids),
  putFlow: (items) => db.putMany('investFlows', items),
  delFlow: (ids) => db.deleteMany('investFlows', ids),
  putVal: (items) => db.putMany('valuations', items),
  delVal: (ids) => db.deleteMany('valuations', ids),
  settings: (s) => db.setKV('settings', s),
  replaceAll: (data) => db.replaceAll(data),
  clearAll: () => db.clearAll(),
};

export async function init({ demo = false } = {}) {
  state.demo = !!demo;
  if (demo) {
    const noop = async () => {};
    persist = Object.fromEntries(Object.keys(persist).map((k) => [k, noop]));
    const { buildDemoData } = await import('./demo.js');
    Object.assign(state, buildDemoData(todayISO(), demo));
  } else {
    const [transactions, categories, recurring, settings, holdings, investFlows, valuations] = await Promise.all([
      db.getAll('transactions'), db.getAll('categories'), db.getAll('recurring'), db.getKV('settings'),
      db.getAll('holdings'), db.getAll('investFlows'), db.getAll('valuations'),
    ]);
    state.holdings = holdings;
    state.investFlows = investFlows;
    state.valuations = valuations;
    state.transactions = transactions;
    state.recurring = recurring;
    state.settings = sanitizeSettings(settings || DEFAULT_SETTINGS);
    state.categories = categories;
    // First launch, or a new built-in category shipped in an update (built-ins are archived, never deleted).
    const have = new Set(categories.map((c) => c.id));
    const missing = DEFAULT_CATEGORIES.filter((c) => !have.has(c.id));
    if (missing.length) {
      state.categories = [...categories, ...missing];
      await persist.putCat(missing);
    }
    // Older profiles have no start date: use the first record (or today) so budgets prorate correctly.
    if (state.settings.onboarded && !state.settings.startDate) {
      const first = transactions.reduce((m, t) => (!m || t.date < m ? t.date : m), '');
      state.settings = sanitizeSettings({ ...state.settings, startDate: first || todayISO() });
      await persist.settings(state.settings);
    }
    db.requestPersistence().then((ok) => { state.persisted = ok; });
  }
  await runRecurring();
  state.ready = true;
  emit('init');
}

/** Generate any fixed items that came due (called at launch and when the app returns to foreground). */
export async function runRecurring(today = todayISO()) {
  const { created, updated } = generateDue(state.recurring, today, newId, Date.now(), state.transactions);
  if (!created.length && !updated.length) return 0;
  // Memory first (a second call a moment later must not generate the same charges again), then ONE atomic write:
  // the charges and the "this month is done" marks land together, or neither does — never a charge without its mark
  // (it would be logged twice next time).
  state.transactions.push(...created);
  const byId = new Map(updated.map((r) => [r.id, r]));
  state.recurring = state.recurring.map((r) => byId.get(r.id) || r);
  await persist.putBatch({ transactions: created, recurring: updated });
  if (state.ready) emit('recurring');
  return created.length;
}

// ── Transactions ────────────────────────────────────────────────────────────

export async function addTransaction(input) {
  const now = Date.now();
  const t = {
    id: newId(),
    type: input.type,
    amount: input.amount,
    categoryId: input.categoryId,
    date: input.date || todayISO(),
    note: (input.note || '').trim().slice(0, 200),
    business: input.type === 'expense' && (!!input.business || input.categoryId === 'business'),
    createdAt: now,
    updatedAt: now,
  };
  // Saved first: if the write fails nothing is shown as recorded, and the caller finds out.
  await persist.putTx([t]);
  state.transactions.push(t);
  emit('tx');
  return t;
}

export async function updateTransaction(id, patch) {
  const prev = state.transactions.find((t) => t.id === id);
  if (!prev) return null;
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  next.note = (next.note || '').trim().slice(0, 200);
  next.business = next.type === 'expense' && (!!next.business || next.categoryId === 'business');
  await persist.putTx([next]);
  const i = state.transactions.findIndex((t) => t.id === id);
  if (i >= 0) state.transactions[i] = next; else state.transactions.push(next);
  emit('tx');
  return next;
}

export async function deleteTransaction(id) {
  const t = state.transactions.find((x) => x.id === id);
  if (!t) return null;
  await persist.delTx([id]);
  state.transactions = state.transactions.filter((x) => x.id !== id);
  emit('tx');
  return t;
}

/**
 * `entry` (just typed in) is a fixed bill paid late: the item already logged its charge on the due day, and this is
 * the same payment with its real date. The charge the item logged is removed and returned (null: nothing to replace).
 */
export async function replaceAutoDouble(entry) {
  const auto = findAutoDouble(state.transactions, state.recurring, entry);
  return auto ? deleteTransaction(auto.id) : null;
}

/** Put back a transaction exactly as it was (undo). */
export async function restoreTransaction(t) {
  if (state.transactions.some((x) => x.id === t.id)) return;
  await persist.putTx([t]);
  if (!state.transactions.some((x) => x.id === t.id)) state.transactions.push(t);
  emit('tx');
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function saveSettings(patch) {
  const next = { ...state.settings, ...patch };
  // Filling in the money on hand (even the same figure again) is a check against the bank: remember when, so
  // the records logged after it carry it forward (cashOnHand) and the runway can say how fresh it is.
  if ('currentSavings' in patch) {
    next.currentSavingsAt = todayISO();
    next.currentSavingsTs = Date.now();
  }
  state.settings = sanitizeSettings(next);
  await persist.settings(state.settings);
  emit('settings');
}

// ── Categories ──────────────────────────────────────────────────────────────

export async function saveCategory(cat) {
  const exists = state.categories.find((c) => c.id === cat.id);
  let next;
  if (exists) {
    next = { ...exists, ...cat };
    state.categories = state.categories.map((c) => (c.id === cat.id ? next : c));
  } else {
    const maxOrder = Math.max(0, ...state.categories.map((c) => c.order));
    next = { archived: false, builtin: false, hint: '', ...cat, id: cat.id || newId(), order: maxOrder + 1 };
    state.categories.push(next);
  }
  await persist.putCat([next]);
  emit('categories');
  return next;
}

/** Categories with history are archived (hidden) so old records keep their name; unused custom ones are deleted. */
export async function removeCategory(id) {
  const used = state.transactions.some((t) => t.categoryId === id) || state.recurring.some((r) => r.categoryId === id);
  const cat = state.categories.find((c) => c.id === id);
  if (!cat) return;
  if (used || cat.builtin) {
    await saveCategory({ ...cat, archived: true });
  } else {
    state.categories = state.categories.filter((c) => c.id !== id);
    await persist.delCat([id]);
    emit('categories');
  }
}

export async function moveCategory(id, dir) {
  const cat = state.categories.find((c) => c.id === id);
  if (!cat) return;
  const list = state.categories.filter((c) => c.type === cat.type && !c.archived).sort((a, b) => a.order - b.order);
  const i = list.findIndex((c) => c.id === id);
  const j = i + dir;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  const changed = list.map((c, k) => ({ ...c, order: k }));
  const byId = new Map(changed.map((c) => [c.id, c]));
  state.categories = state.categories.map((c) => byId.get(c.id) || c);
  await persist.putCat(changed);
  emit('categories');
}

// ── Recurring ───────────────────────────────────────────────────────────────

export async function saveRecurring(r) {
  const exists = state.recurring.some((x) => x.id === r.id);
  state.recurring = exists ? state.recurring.map((x) => (x.id === r.id ? r : x)) : [...state.recurring, r];
  await persist.putRec([r]);
  await runRecurring();
  emit('recurring');
}

export async function deleteRecurring(id) {
  state.recurring = state.recurring.filter((r) => r.id !== id);
  await persist.delRec([id]);
  emit('recurring');
}

// ── Backup / reset ──────────────────────────────────────────────────────────

export async function replaceAllData(data) {
  const full = { holdings: [], investFlows: [], valuations: [], ...data };
  // A backup from before a built-in category shipped: add it, as a launch would.
  const have = new Set(full.categories.map((c) => c.id));
  const missing = DEFAULT_CATEGORIES.filter((c) => !have.has(c.id)).map((c) => ({ ...c }));
  if (missing.length) full.categories = [...full.categories, ...missing];
  await persist.replaceAll(full);
  state.transactions = full.transactions;
  state.categories = full.categories;
  state.recurring = full.recurring;
  state.holdings = full.holdings;
  state.investFlows = full.investFlows;
  state.valuations = full.valuations;
  state.settings = sanitizeSettings(full.settings);
  // Fixed items that came due since the backup was made: log them now, as a launch would. Otherwise they are
  // neither spent nor reserved until the app next comes to the foreground (and 补记 would count them twice).
  await runRecurring();
  emit('restore');
}

export async function eraseEverything() {
  await persist.clearAll();
  state.transactions = [];
  state.recurring = [];
  state.holdings = [];
  state.investFlows = [];
  state.valuations = [];
  state.categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  state.settings = { ...DEFAULT_SETTINGS };
  await persist.putCat(state.categories);
  emit('restore');
}

export function snapshot() {
  return {
    transactions: state.transactions,
    categories: state.categories,
    recurring: state.recurring,
    settings: state.settings,
    holdings: state.holdings,
    investFlows: state.investFlows,
    valuations: state.valuations,
  };
}

// ── Investments ─────────────────────────────────────────────────────────────

export function saveInvestPlan(patch) {
  return saveSettings({ invest: { ...state.settings.invest, ...patch } });
}

export async function saveHolding(h) {
  const exists = state.holdings.find((x) => x.id === h.id);
  let next;
  if (exists) {
    next = { ...exists, ...h };
    state.holdings = state.holdings.map((x) => (x.id === h.id ? next : x));
  } else {
    const maxOrder = Math.max(-1, ...state.holdings.map((x) => x.order));
    next = { archived: false, note: '', kind: 'other', ...h, id: h.id || newId(), order: maxOrder + 1, createdAt: Date.now() };
    state.holdings.push(next);
  }
  next.name = String(next.name || '').trim().slice(0, 30);
  await persist.putHold([next]);
  emit('invest');
  return next;
}

/** Holdings with history are archived so the performance record stays intact; empty ones are deleted. */
export async function removeHolding(id) {
  const h = state.holdings.find((x) => x.id === id);
  if (!h) return;
  const used = state.investFlows.some((f) => f.holdingId === id) || state.valuations.some((v) => v.holdingId === id);
  if (used) {
    await saveHolding({ ...h, archived: true });
  } else {
    state.holdings = state.holdings.filter((x) => x.id !== id);
    await persist.delHold([id]);
    emit('invest');
  }
}

export async function addFlow({ holdingId, type, amount, date, note }) {
  const f = {
    id: newId(), holdingId, type: type === 'out' ? 'out' : 'in', amount, date: date || todayISO(),
    note: String(note || '').trim().slice(0, 120), createdAt: Date.now(),
  };
  state.investFlows.push(f);
  await persist.putFlow([f]);
  emit('invest');
  return f;
}

export async function deleteFlow(id) {
  const f = state.investFlows.find((x) => x.id === id);
  if (!f) return null;
  state.investFlows = state.investFlows.filter((x) => x.id !== id);
  await persist.delFlow([id]);
  emit('invest');
  return f;
}

/** Record market values for several holdings at once: [{ holdingId, value }]. */
export async function addValuations(entries, date = todayISO()) {
  const now = Date.now();
  const items = entries.map((e, k) => ({ id: newId(), holdingId: e.holdingId, value: e.value, date, createdAt: now + k }));
  state.valuations.push(...items);
  await persist.putVal(items);
  emit('invest');
  return items;
}

export async function deleteValuation(id) {
  const v = state.valuations.find((x) => x.id === id);
  if (!v) return null;
  state.valuations = state.valuations.filter((x) => x.id !== id);
  await persist.delVal([id]);
  emit('invest');
  return v;
}

/** Put a deleted investment record back (undo). */
export async function restoreInvestRecord(kind, item) {
  if (kind === 'flow') { state.investFlows.push(item); await persist.putFlow([item]); }
  if (kind === 'valuation') { state.valuations.push(item); await persist.putVal([item]); }
  emit('invest');
}
