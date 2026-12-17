// A fixed bill paid late or early (1.5.2): a payment typed in by hand settles the due date NEAREST to it, not the month
// it happens to be dated in — Apple's 30th-of-the-month bill paid on 1 Nov is October's; November's (30 Nov) is still
// to come. The same name counts as the same bill at another amount, and a late payment typed in after the item already
// logged its charge replaces that charge. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkData } from '../src/core/health.js';
import { dueMonthFor, findAutoDouble, generateDue, paidByHand, sameBill } from '../src/core/recurring.js';
import { upcomingRecurring } from '../src/core/analysis.js';
import { DEFAULT_CATEGORIES } from '../src/core/categories.js';
import { sanitizeSettings } from '../src/core/settings.js';

let n = 0;
const tx = (date, amount, categoryId = 'subscriptions', extra = {}) => ({
  id: `p${++n}`, type: 'expense', amount, categoryId, date, note: '', business: false, createdAt: n, updatedAt: n, ...extra,
});
const apple = { id: 'apple', type: 'expense', amount: 2830, categoryId: 'subscriptions', note: 'Apple 订阅', day: 30, active: true, startMonth: '2026-09', lastMonth: '2026-09' };
const auto = (date, extra = {}) => tx(date, 2830, 'subscriptions', { recurringId: 'apple', note: 'Apple 订阅', ...extra });
const hand = (date, amount = 2830) => tx(date, amount, 'subscriptions', { note: 'Apple 订阅' });
const ids = () => { let i = 0; return () => `g${++i}`; };

test('a payment settles the due date nearest to it', () => {
  assert.equal(dueMonthFor(apple, '2026-11-01'), '2026-10'); // two days late: October's bill
  assert.equal(dueMonthFor(apple, '2026-12-04'), '2026-11'); // four days late: November's
  assert.equal(dueMonthFor(apple, '2026-11-30'), '2026-11');
  assert.equal(dueMonthFor(apple, '2026-12-28'), '2026-12'); // two days early: December's
  assert.equal(dueMonthFor(apple, '2026-11-15'), '2026-11'); // far from both: its own month, as ever
  // rent due on the 25th paid on 5 Nov is November's, paid early — not October's, ten days late
  assert.equal(dueMonthFor({ day: 25 }, '2026-11-05'), '2026-11');
  assert.equal(dueMonthFor({ day: 25 }, '2026-11-01'), '2026-10'); // …but a week after October's it is October's
  // rent due on the 1st paid on 30 Sep is October's
  assert.equal(dueMonthFor({ day: 1 }, '2026-09-30'), '2026-10');
  assert.equal(dueMonthFor({ day: 1 }, '2026-09-10'), '2026-09');
  // a short month: due on the 31st is due on 28 Feb
  assert.equal(dueMonthFor({ day: 31 }, '2027-03-02'), '2027-02');
});

test('Apple paid on 1 Nov and 4 Dec: October and November are paid, December\'s bill is still to come', () => {
  const txs = [auto('2026-09-30'), hand('2026-11-01'), hand('2026-12-04')];
  const paid = paidByHand(txs, [{ ...apple, lastMonth: '2026-11' }]);
  assert.equal(paid.get('apple|2026-10')?.date, '2026-11-01');
  assert.equal(paid.get('apple|2026-11')?.date, '2026-12-04');
  assert.equal(paid.has('apple|2026-12'), false);
  // November's charge is not logged on 30 Nov on top of the 1 Nov payment …
  const g = generateDue([apple], '2026-11-30', ids(), 1, [auto('2026-09-30'), hand('2026-11-01')]);
  assert.deepEqual(g.created.map((c) => c.date), ['2026-11-30']);   // … October's is covered, November's is logged on its day
  // … and December's is, on 30 Dec
  const dec = generateDue([{ ...apple, lastMonth: '2026-11' }], '2026-12-30', ids(), 1, txs);
  assert.deepEqual(dec.created.map((c) => c.date), ['2026-12-30']);
  // meanwhile it is still reserved: the bill due on 30 Dec is not the 4 Dec payment's
  const rec = [{ ...apple, lastMonth: '2026-11' }];
  assert.equal(upcomingRecurring(rec, '2026-12-08', '2026-12-31', 'expense', txs), 2830);
});

test('the same name is the same bill at another amount (a utility bill varies)', () => {
  const tnb = { type: 'expense', categoryId: 'utilities', amount: 3585, note: '电费' };
  const entry = (amount, note = '电费', categoryId = 'utilities') => tx('2026-11-19', amount, categoryId, { note });
  assert.equal(sameBill(entry(4240), tnb), true);
  assert.equal(sameBill(entry(1800), tnb), true);              // half is still within reason
  assert.equal(sameBill(entry(9000), tnb), false);             // 2.5 times is another bill
  assert.equal(sameBill(entry(4240, '水费'), tnb), false);     // another name at that amount: no
  assert.equal(sameBill(entry(4240, '电费', 'shopping'), tnb), false);
  assert.equal(sameBill(entry(4240, ''), tnb), false);         // no name, no match
  const item = { id: 'tnb', ...tnb, day: 19, active: true, startMonth: '2026-09', lastMonth: '2026-10' };
  assert.equal(paidByHand([entry(4240)], [item]).get('tnb|2026-11')?.amount, 4240);
});

test('a late payment typed in after the item already logged its charge replaces that charge', () => {
  const logged = auto('2026-11-30');
  const paidLate = hand('2026-12-04');
  const txs = [auto('2026-09-30'), logged, paidLate];
  const rec = [{ ...apple, lastMonth: '2026-11' }];
  assert.equal(findAutoDouble(txs, rec, paidLate)?.id, logged.id);
  // not for a payment far from the charge, another bill, or an entry the item made itself
  assert.equal(findAutoDouble(txs, rec, hand('2026-12-20')), null);
  assert.equal(findAutoDouble(txs, rec, tx('2026-12-04', 2830, 'food', { note: 'Apple 订阅' })), null);
  assert.equal(findAutoDouble(txs, rec, logged), null);
  // the data check says so too while both are there
  const issues = checkData({ categories: DEFAULT_CATEGORIES, settings: sanitizeSettings({ expectedIncome: 500000, startDate: '2026-09-01' }), today: '2026-12-05', transactions: txs, recurring: rec }).filter((i) => i.kind === 'fixed-double');
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].txIds.sort(), [logged.id, paidLate.id].sort());
  // and a payment for the NEXT charge is no double of this one
  assert.equal(checkData({ categories: DEFAULT_CATEGORIES, settings: sanitizeSettings({ expectedIncome: 500000, startDate: '2026-09-01' }), today: '2026-12-05', transactions: [auto('2026-09-30'), hand('2026-11-01')], recurring: [{ ...apple, lastMonth: '2026-10' }] }).filter((i) => i.kind === 'fixed-double').length, 0);
});

test('store: typing in the late payment makes the logged charge give way, undo-able', async (t) => {
  const store = await import('../src/data/store.js');
  await store.init({ demo: true });
  const logged = auto('2026-11-30');
  store.state.transactions = [auto('2026-09-30'), logged];
  store.state.recurring = [{ ...apple, lastMonth: '2026-11' }];
  const saved = await store.addTransaction({ type: 'expense', amount: 2830, categoryId: 'subscriptions', note: 'Apple 订阅', date: '2026-12-04' });
  const removed = await store.replaceAutoDouble(saved);
  assert.equal(removed.id, logged.id);
  assert.deepEqual(store.state.transactions.map((x) => x.date).sort(), ['2026-09-30', '2026-12-04']);
  assert.equal(await store.replaceAutoDouble(saved), null);   // nothing left to replace
  await store.restoreTransaction(removed);                     // undo
  assert.equal(store.state.transactions.length, 3);
});
