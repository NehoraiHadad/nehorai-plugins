import { expect, it } from 'vitest';
import {
  admitHeld,
  initialBalance,
  decidePayment,
  requestCancel,
  requestErasure,
  scanPayments,
  scanWindows,
  startScan,
  type Subscriber,
  type PaymentFact,
  type RenewalRow,
} from '../src/core/index.js';
import { DAY, HOUR } from '../src/core/periods.js';
import { account } from './runtime-fixture.js';
import { input, live, pending, row, feb, now, policy } from './subscriptions-fixture.js';

const resolution = { action: 'fulfilled' as const, by: 'operator', note: 'checked', atMs: feb };
function decide(s: Subscriber, listed: RenewalRow, lookup = listed, at = feb, previous: PaymentFact | null = null) {
  const writes = decidePayment(pending(s, listed), [s], lookup, previous, at, policy);
  const next = writes.find((r) => r.type === 'pending')!;
  const fact = writes.find((r) => r.type === 'payment')!;
  const subscriber = writes.find((r) => r.type === 'subscriber')!;
  return { next, fact, subscriber, alerts: writes.flatMap((e) => (e.type === 'effect' && e.task.kind === 'alert' ? [e.task.alert.reason] : [])) };
}

it('keeps the cursor on incomplete reads and alerts once after three hours', () => {
  let scan = startScan(account, now);
  const start = scan.nextCheckAtMs;
  for (let i = 0; i < 6; i++) {
    const result = scanPayments(scan, { complete: false, items: [] }, [], [], start + i * HOUR);
    scan = result.scan;
    expect(scan.nextCheckAtMs).toBe(start + (i + 1) * HOUR);
    expect(scan.completeThroughMs).toBe(now);
    expect(result.writes.length).toBe(i === 3 ? 2 : 1);
  }
  expect(scanPayments(scan, { complete: true, items: [] }, [], [], start + 6 * HOUR).scan.incompleteSinceMs).toBeNull();
});
it('covers older history, skips checkout rows and other customers, and deduplicates overlapping listings', () => {
  const { subscriber: s } = live();
  const scan = startScan(account, now);
  expect(scanWindows(scan, now)[0].fromMs).toBe(now - 7 * DAY);
  const at = now + 190 * DAY;
  const windows = scanWindows(scan, at);
  expect(windows[0].fromMs).toBeLessThanOrEqual(at - 45 * DAY);
  expect(windows[1].fromMs).toBeLessThan(at - 46 * DAY);
  const other = row();
  other.payment.customerId = 'other';
  const r = row();
  const listing = { complete: true, items: [r, r, other, { ...r, reference: 'app:a.1', recurringItemIds: [] }] };
  const first = scanPayments(scan, listing, [s], [], at);
  expect(first.ignored).toBe(2);
  expect(first.writes.length).toBe(2);
  const { next } = decide(s, r);
  expect(next.nextCheckAtMs).toBeNull();
  expect(scanPayments(first.scan, listing, [s], [next], at + DAY).writes.length).toBe(1);
  expect(decidePayment(next, [s], r, null, at, policy)).toEqual([]);
});
it('never infers ownership from the price or customer', () => {
  const { subscriber: s } = live();
  for (const ids of [[], ['foreign']]) {
    const result = decide(s, { ...row(), recurringItemIds: ids });
    expect(result.next.nextCheckAtMs).toBe(feb + HOUR);
    expect(result.fact).toBeUndefined();
    expect(result.alerts).toEqual(['renewal_unattributed']);
  }
});
it('records clean declines without granting, holds contradictory ones', () => {
  const { subscriber: s } = live();
  const decline = { ...row(), shown: 'declined' as const };
  const clean = decide(s, decline);
  expect(clean.alerts).toEqual([]);
  expect(clean.fact.disposition.status).toBe('declined');
  expect(admitHeld(s, clean.fact, 1, 'evidence', resolution, policy).ok).toBe(false);
  const conflict = decide(s, row(), decline);
  expect(conflict.fact.disposition).toMatchObject({ hold: { reason: 'unclear' } });
  expect(admitHeld(s, conflict.fact, 1, 'evidence', resolution, policy).ok).toBe(false);
});
it('leaves a legacy refund final on a later successful renewal read', () => {
  const { subscriber } = live();
  const unsure = { ...row(), shown: 'unsure' as const };
  const { fact } = decide(subscriber, unsure, unsure, feb + 7 * DAY);
  for (const field of Object.keys(initialBalance(true))) Reflect.deleteProperty(fact, field);
  if (fact.disposition.status === 'held') fact.disposition.hold.resolution = { ...resolution, action: 'refunded' };
  const proven = decide(subscriber, unsure, row(), feb + 8 * DAY, fact);
  expect(proven.fact).toBeUndefined();
  expect(proven.next.nextCheckAtMs).toBeNull();
});

it('keeps unproven holds due after dismissal and alerts again on proof', () => {
  const { subscriber: s } = live();
  const unsure = { ...row(), shown: 'unsure' as const };
  expect(decide(s, unsure).fact).toBeUndefined();
  const { next, fact } = decide(s, unsure, unsure, feb + 7 * DAY);
  expect(next.nextCheckAtMs).toBe(feb + 8 * DAY);
  expect(admitHeld(s, fact, 1, 'evidence', resolution, policy).ok).toBe(false);
  if (fact.disposition.status === 'held') fact.disposition.hold.resolution = { ...resolution, action: 'dismissed' };
  const proven = decide(s, unsure, row(), feb + 8 * DAY, fact);
  expect(proven.alerts).toEqual(['payment_held']);
  expect(proven.fact.disposition).toMatchObject({ hold: { resolution: null } });
  expect(proven.next.nextCheckAtMs).toBeNull();
  expect(proven.fact.evidence).toMatchObject({
    listed: { shown: 'unsure', shownAtMs: feb },
    lookup: { shown: 'succeeded' },
    readAtMs: feb + 8 * DAY,
  });
});
it('keeps grace through midnight, takes an in-period retry and reports only the lapse after a card replacement', () => {
  const { subscriber: s } = live();
  const r = row(feb + 4 * DAY);
  r.payment.paymentMethodId = 'other';
  expect(s.subscriptions[0].entitledUntilMs).toBeGreaterThan(feb);
  const result = decide(s, r, r, feb + 4 * DAY);
  expect(result.alerts).toEqual(['late_grant']);
  expect(result.subscriber.subscriptions[0]).toMatchObject({
    paymentMethodId: 'other',
    order: { terms: { paymentMethodId: 'card' }, termsMismatch: false },
  });
  expect(result.subscriber.owed[0].kind).toBe('late_grant');
  expect(result.subscriber.subscriptions[0].periods.map((p) => p.index)).toEqual([0, 1]);
  expect(decide(result.subscriber, row(feb, '3')).fact.disposition).toMatchObject({ hold: { reason: 'duplicate' } });
});
it('uses the listed method when lookup omits it and keeps the saved method when both omit it', () => {
  const { subscriber } = live();
  const listed = row();
  const lookup = row();
  lookup.payment.paymentMethodId = null;
  listed.payment.paymentMethodId = 'replacement';
  expect(decide(subscriber, listed, lookup).subscriber.subscriptions[0].paymentMethodId).toBe('replacement');
  expect(decide(subscriber, lookup).subscriber.subscriptions[0].paymentMethodId).toBe('card');
});
it('holds gaps, ambiguous ids, offsetless dates, mismatches and charges at creation', () => {
  const { subscriber: s } = live();
  const gap = row(feb + 32 * DAY);
  const noZone = row();
  noZone.payment.date = '2026-02-16T00:00:00';
  for (const r of [noZone, gap, { ...row(), recurringItemIds: ['r', 'x'] }]) {
    expect(decide(s, r).fact.disposition).toMatchObject({ hold: { reason: 'unclear' } });
  }
  expect(decide(s, row(now)).fact.disposition).toMatchObject({ hold: { reason: 'duplicate' } });
  s.subscriptions[0].order!.termsMismatch = true;
  expect(decide(s, row()).fact.disposition).toMatchObject({ hold: { reason: 'unclear' } });
});
it('allows one explicit override only, never a paid period, erasure or the cutoff', () => {
  const { subscriber: s } = live();
  const r = row();
  r.payment.currency = 'USD';
  const wrong = decide(s, r).fact;
  expect(wrong.disposition).toMatchObject({ hold: { reason: 'wrong_amount' } });
  expect(admitHeld(s, wrong, 1, 'period', resolution, policy)).toEqual({ ok: false, reason: 'wrong_currency' });
  const { fact } = decide(s, row(), row(feb + 32 * DAY));
  expect(admitHeld(s, fact, 1, 'period', resolution, policy).ok).toBe(true);
  expect(admitHeld(s, fact, 0, 'period', resolution, policy).ok).toBe(false);
  const erased = requestErasure({ ...input, subscriber: s }, policy)!.subscriber;
  expect(admitHeld(erased, fact, 1, 'period', resolution, policy).ok).toBe(false);
  const stopped = requestCancel(s, 1, 'user', 'done', feb, policy)!.subscriber;
  expect(admitHeld(stopped, fact, 1, 'period', resolution, policy).ok).toBe(false);
  for (const sub of [erased, stopped]) {
    const late = decide(sub, row());
    expect(late.fact.disposition).toMatchObject({ hold: { reason: 'late' } });
    expect(late.subscriber.owed[0].kind).toBe('refund');
  }
  const after = requestCancel(s, 1, 'admin', 'done', feb + 1, policy)!.subscriber;
  expect(decide(after, row()).fact.disposition.status).toBe('fulfilled');
});
it('never replaces a fact owned by a checkout', () => {
  const { subscriber: s, read } = live();
  const p = pending(s, row(feb, '1'));
  expect(decidePayment(p, [s], row(feb, '1'), read.facts[0], feb, policy)).toEqual([{ ...p, version: 2, nextCheckAtMs: null }]);
});
it('holds an adapter contradiction immediately and keeps looking for proof', () => {
  const { subscriber: s } = live();
  const next = decidePayment(pending(s), [s], { ...row(), shown: 'contradictory' }, null, feb, policy);
  expect(next.find((r) => r.type === 'payment')?.disposition).toMatchObject({ hold: { reason: 'unclear' } });
  expect(next.find((r) => r.type === 'pending')?.nextCheckAtMs).toBe(feb + HOUR);
});

it('alerts once even when another incomplete scan precedes the first decision', () => {
  const { subscriber } = live();
  const r = { ...row(), recurringItemIds: [] };
  const scan = startScan(account, now);
  const rescan = (p: ReturnType<typeof pending>, at: number) =>
    scanPayments(scan, { items: [r], complete: false }, [subscriber], [p], at).writes.find((w) => w.type === 'pending')!;
  const next = rescan(pending(subscriber, r), feb + HOUR);
  const writes = decidePayment(next, [subscriber], null, null, feb + HOUR, policy);
  expect(writes).toContainEqual(expect.objectContaining({ type: 'effect' }));
  const again = rescan(writes.find((w) => w.type === 'pending')!, feb + 2 * HOUR);
  expect(decidePayment(again, [subscriber], null, null, feb + 2 * HOUR, policy)).toHaveLength(1);
});

it.each(['app:sub:buyer.1', 'other:first.1'])('keeps %s without an item id unattributed', (reference) => {
  const { subscriber } = live();
  const r = { ...row(), recurringItemIds: [], reference };
  const p = pending(subscriber, r);
  expect(p).toBeDefined();
  expect(decide(subscriber, r).alerts).toEqual(['renewal_unattributed']);
});
