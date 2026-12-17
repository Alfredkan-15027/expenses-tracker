// Fixed monthly items (rent, phone plan, subscriptions, salary…) that are logged automatically.
import { addMonths, dateInMonth, dayOf, monthOf, monthRange, parseISO } from './dates.js';

const MAX_BACKFILL_MONTHS = 12;

/**
 * Create transactions for every recurring item that has come due up to `today`.
 * Idempotent: each item remembers the last month it generated (`lastMonth`),
 * so deleting a generated entry never brings it back.
 */
export function generateDue(recurring, today, newId, now = Date.now(), txs = []) {
  const cur = monthOf(today);
  const created = [];
  const updated = [];
  // A month already paid by hand (rent transferred early, typed in as a normal entry) is done: logging it on its
  // day as well would count it twice.
  const byHand = paidByHand(txs, recurring);
  for (const r of recurring) {
    if (!r.active) continue;
    let from = r.lastMonth ? addMonths(r.lastMonth, 1) : (r.startMonth || cur);
    const floor = addMonths(cur, -MAX_BACKFILL_MONTHS + 1);
    if (from < floor) from = floor;
    if (from > cur) continue;
    let last = r.lastMonth || null;
    for (const ym of monthRange(from, cur)) {
      const date = dateInMonth(ym, r.day);
      if (date > today) break;
      last = ym;
      if (byHand.has(`${r.id}|${ym}`)) continue;
      created.push({
        id: newId(),
        type: r.type,
        amount: r.amount,
        categoryId: r.categoryId,
        note: r.note || '',
        date,
        business: !!r.business,
        recurringId: r.id,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (last !== (r.lastMonth || null)) updated.push({ ...r, lastMonth: last });
  }
  return { created, updated };
}

/**
 * Initial state for a new recurring item.
 * includeThisMonth: log this month too (now if the day already passed, otherwise on the day). Turn it off when
 * this month's payment is already recorded by hand, so it is not counted twice.
 */
export function newRecurring({ id, type, amount, categoryId, note, day, business, includeThisMonth = true }, today) {
  const cur = monthOf(today);
  return {
    id, type, amount, categoryId, note: note || '', day, business: !!business, active: true,
    startMonth: cur,
    lastMonth: includeThisMonth ? null : cur,
  };
}

/** The brand-like first word of a note ("Claude Pro 订阅" → "claude"), or '' when it has no Latin word. */
export const firstWord = (note) => (String(note || '').toLowerCase().match(/[a-z][a-z0-9]{2,}/) || [''])[0];

/** Within max(RM 1, 5%) of a fixed item's amount. */
export const nearAmount = (a, amount) => Math.abs(a - amount) <= Math.max(100, Math.round(amount * 0.05));

/**
 * Could entry `t` be this fixed item's charge: same kind, category and about the amount, and not a bill whose name
 * says otherwise ("Maxis 手机" is not "Unifi 宽带" at a similar price). A note with no Latin word ("九月房租") can't
 * tell, so it still matches. The very same name also counts at another amount, within reason (half to double): a
 * utility bill is not the same every month, and a bill typed in under its own name is that bill — unless `strict`
 * (is it the very same charge twice? then only about the same amount will do).
 */
export function sameBill(t, { type, categoryId, amount, note }, strict = false) {
  if (t.type !== type || t.categoryId !== categoryId) return false;
  if (!nearAmount(t.amount, amount)) {
    if (strict) return false;
    const name = (t.note || '').trim();
    return !!name && name === (note || '').trim() && t.amount * 2 >= amount && t.amount <= amount * 2;
  }
  const a = firstWord(t.note);
  const b = firstWord(note);
  return !a || !b || a === b;
}

const DAY_MS = 86_400_000;
const daysFrom = (a, b) => Math.round((parseISO(b) - parseISO(a)) / DAY_MS); // b − a, in days
/** A payment this many days (or fewer) before or after a due date still settles that due date. */
export const DUE_GRACE_DAYS = 7;

/**
 * Which month's due date a payment typed in by hand settles: the nearest one. A bill due on the 30th and paid on
 * 1 Nov settles 30 Oct's — not November's, whose bill (30 Nov) is still to come — and one paid on 4 Dec settles
 * 30 Nov's. The neighbouring month's due date counts only within DUE_GRACE_DAYS of it (so rent due on the 25th and
 * paid on 5 Nov is still November's, paid early); otherwise it is the entry's own month's, as ever.
 */
export function dueMonthFor(item, date) {
  const ym = monthOf(date);
  let best = ym;
  let bestGap = Math.abs(daysFrom(date, dateInMonth(ym, item.day)));
  const prev = addMonths(ym, -1);
  const late = daysFrom(dateInMonth(prev, item.day), date); // days after the previous month's due date
  if (late >= 0 && late <= DUE_GRACE_DAYS && late <= bestGap) { best = prev; bestGap = late; }
  const next = addMonths(ym, 1);
  const early = daysFrom(date, dateInMonth(next, item.day)); // days before the next month's due date
  if (early >= 0 && early <= DUE_GRACE_DAYS && early < bestGap) best = next;
  return best;
}

/**
 * Fixed-item months paid by hand: an entry typed in that month that looks like the item's charge (sameBill) while
 * the item logged nothing itself that month — or, paid late, a month before it that went unpaid (see arrears below).
 * One entry stands for one item only (largest items first).
 * Map(`${itemId}|${YYYY-MM}` → the entry).
 */
export function paidByHand(txs = [], recurring = []) {
  const out = new Map();
  if (!txs.length) return out;
  const logged = new Set(txs.filter((t) => t.recurringId).map((t) => `${t.recurringId}|${monthOf(t.date)}`));
  const used = new Set();
  const items = recurring.filter((r) => r.active && r.amount > 0).sort((a, b) => b.amount - a.amount);
  for (const r of items) {
    // Each entry settles the due date nearest to it (dueMonthFor); of several for one due date, the closest to it.
    const best = new Map();
    for (const t of txs) {
      if (t.recurringId || used.has(t.id) || !sameBill(t, r)) continue;
      const m = dueMonthFor(r, t.date);
      const key = `${r.id}|${m}`;
      if (logged.has(key) || (r.startMonth && r.startMonth > m)) continue;
      const gap = Math.abs(daysFrom(dateInMonth(m, r.day), t.date));
      const b = best.get(key);
      if (!b || gap < b.gap || (gap === b.gap && Math.abs(t.amount - r.amount) < Math.abs(b.t.amount - r.amount))) best.set(key, { t, gap });
    }
    for (const [key, { t }] of best) {
      if (out.has(key)) continue;
      out.set(key, t);
      used.add(t.id);
    }
  }
  // Arrears: a bill typed in for a month that already has its charge, while the month just before it has none — last
  // month's water bill paid late. It settles that month. Only the month before: a bill further back is too unsure a
  // guess. Utility bills vary from month to month, so the same note (水费) is enough here as well as a near amount.
  for (const r of items) {
    for (const t of txs) {
      if (t.recurringId || used.has(t.id) || !(sameBill(t, r) || sameNote(t, r))) continue;
      const ym = monthOf(t.date);
      if (!logged.has(`${r.id}|${ym}`) && !out.has(`${r.id}|${ym}`)) continue;
      const m = addMonths(ym, -1);
      const key = `${r.id}|${m}`;
      if ((r.startMonth && r.startMonth > m) || logged.has(key) || out.has(key)) continue;
      out.set(key, t);
      used.add(t.id);
    }
  }
  return out;
}

const sameNote = (t, r) => t.type === r.type && t.categoryId === r.categoryId && !!(t.note || '').trim() && (t.note || '').trim() === (r.note || '').trim();

/**
 * The charge a fixed item logged itself that an entry just typed in by hand is the same payment as: same bill, and
 * it settles the due date that charge was logged for, within 10 days of it. Null when there is none. (A payment made
 * late is typed in after the item already logged its charge on the due day: one of the two has to go.)
 */
export function findAutoDouble(txs, recurring, entry) {
  if (!entry || entry.recurringId) return null;
  let best = null;
  for (const r of recurring) {
    if (!sameBill(entry, r)) continue;
    const m = dueMonthFor(r, entry.date);
    for (const t of txs) {
      if (t.recurringId !== r.id || t.id === entry.id || monthOf(t.date) !== m) continue;
      const gap = Math.abs(daysFrom(t.date, entry.date));
      if (gap <= 10 && (!best || gap < best.gap)) best = { t, gap };
    }
  }
  return best ? best.t : null;
}

/**
 * An entry this month that looks like the same fixed item: typed in by hand, or (when `recurring` is passed) logged
 * by a fixed item that has since been deleted — its entries stay, so adding the item back must not log them again.
 */
export function findManualMatch(transactions, item, today, recurring = null) {
  if (!item.amount) return null;
  const cur = monthOf(today);
  const live = recurring ? new Set(recurring.map((r) => r.id)) : null;
  return transactions.find((t) => (!t.recurringId || (live && !live.has(t.recurringId)))
    && monthOf(t.date) === cur && sameBill(t, item)) || null;
}

/**
 * Switch a paused item back on. It resumes from now: charges that fell due while it was paused are not logged
 * afterwards (without this the app would "catch up" every paused month, up to a year of them).
 */
export function resumeRecurring(r, today) {
  const cur = monthOf(today);
  const floor = dateInMonth(cur, r.day) <= today ? cur : addMonths(cur, -1);
  return { ...r, active: true, lastMonth: !r.lastMonth || r.lastMonth < floor ? floor : r.lastMonth };
}

/**
 * A hand-typed entry shows what the fixed item costs now (plan upgrade, price rise): take its amount, name and
 * day, and don't log that entry's month again. A date after `today` (likely a typo) can't mark a month that hasn't
 * come. `daySince`: the day was set from this entry — the data check compares it with charges from then on only.
 */
export function repriceRecurring(r, { amount, note, date }, today = date) {
  const since = date < today ? date : today;
  const m = monthOf(since);
  return {
    ...r, amount, note: note || r.note, day: dayOf(date), daySince: since,
    lastMonth: !r.lastMonth || r.lastMonth < m ? m : r.lastMonth,
  };
}

export function nextDueDate(r, today) {
  const cur = monthOf(today);
  const thisMonth = dateInMonth(cur, r.day);
  const doneThisMonth = r.lastMonth && r.lastMonth >= cur;
  if (!doneThisMonth && thisMonth >= today) return thisMonth;
  // Marked done past this month: the next charge logged is the month after that one.
  const next = r.lastMonth && r.lastMonth > cur ? r.lastMonth : cur;
  return dateInMonth(addMonths(next, 1), r.day);
}
