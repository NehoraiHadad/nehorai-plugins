import { expect, it } from 'vitest';
import { decidePayment, openSubscription, orderAnswer, requestErasure, scanPayments, startScan } from '../src/core/index.js';
import { resolveOrder } from '../src/core/lifecycle.js';
import { DAY } from '../src/core/periods.js';
import { providerOk } from '../src/types/provider-result.js';
import { setup } from './subscription-runtime-fixture.js';
import { activate, feb, input, item, live, now, policy, recheck, row } from './subscriptions-fixture.js';

const other = { ...item, id: 'other' };
const ended = { ...other, status: 'ended' as const, providerStatus: 1 };
const quiet = (result: ReturnType<typeof recheck>) =>
  result.writes.some(w => w.type === 'effect' && w.task.kind === 'provider_quiet');

it.each([
  { items: [ended], terminal: false },
  { items: [ended, { ...ended, id: 'extra' }], terminal: false },
  { items: [ended, { ...ended, id: item.id }], terminal: true },
])('checks the answered id after local closure with $items', ({ items, terminal }) => {
  const { subscriber, read, attempt } = activate();
  const closed = recheck(subscriber, read, items, now + 60000);
  expect(closed.subscriber.subscriptions[0].order?.state).toBe('ended');
  const answer = orderAnswer(closed.subscriber, attempt!, providerOk({ recurringItemId: item.id }), now + 60001, policy);
  const erased = requestErasure({ ...input, subscriber: answer.subscriber, nowMs: feb }, policy)!;
  const absent = recheck(erased.subscriber, read, [], feb);
  expect(quiet(absent)).toBe(terminal);
  if (!terminal) {
    expect(absent.subscriber.subscriptions[0].order?.observedIds).toEqual([item.id]);
    expect(quiet(recheck(absent.subscriber, read, [{ ...ended, id: item.id }], feb + 1))).toBe(true);
  }
});

it('respects an operator decision covering the late answer', () => {
  const { subscriber, read, attempt } = activate();
  const seen = recheck(subscriber, read, [item, other], now + 60000);
  const closed = resolveOrder(seen.subscriber, 1, [item.id, other.id], 'admin', 'verified', now + 60001, policy)!;
  const answer = orderAnswer(closed.subscriber, attempt!, providerOk({ recurringItemId: item.id }), now + 60002, policy);
  expect(answer.subscriber.subscriptions[0].order).toEqual(closed.subscriber.subscriptions[0].order);
});

it('records the real create answer even after the worker inferred success for another id', async () => {
  const f = setup();
  await f.pay();
  f.provider.createOrder = async () => {
    f.clock.ms += 60000;
    f.items.push(other);
    await f.sweep();
    return providerOk({ recurringItemId: item.id });
  };
  await f.sweep();
  const order = (await f.subscriber()).subscriptions[0].order!;
  expect(await f.storage.get('attempt', order.attemptKeys[0])).toMatchObject({
    version: 3, state: 'succeeded', providerIds: { recurringItemId: item.id },
  });
  expect(order).toMatchObject({ state: 'unresolved', recurringItemId: null, observedIds: [other.id, item.id] });
  await f.sweep();
  expect((await f.subscriber()).subscriptions[0].order?.recurringItemId).toBeNull();
});

it('allows a documented decision only while the known order is missing and preserves its renewals', () => {
  const { subscriber, read } = live();
  const missing = recheck(subscriber, read, [], feb).subscriber;
  const resolve = (s: typeof subscriber, by = 'operator', note = 'verified') =>
    resolveOrder(s, 1, [item.id], by, note, feb + 1, policy);
  expect(resolve(recheck(missing, read, [item], feb + 1).subscriber)).toBeNull();
  expect(resolve(missing, ' ')).toBeNull();
  expect(resolve(missing, 'operator', ' ')).toBeNull();
  expect(openSubscription({ ...input, subscriber: missing, nowMs: feb })).toBeNull();
  const erased = requestErasure({ ...input, subscriber: missing, nowMs: feb }, policy)!;
  expect(quiet(recheck(erased.subscriber, read, [], feb))).toBe(false);
  expect(quiet(recheck(resolve(erased.subscriber)!.subscriber, read, [], feb + 2))).toBe(true);
  const closed = resolve(missing)!.subscriber;
  expect(closed.subscriptions[0]).toMatchObject({
    periods: subscriber.subscriptions[0].periods,
    order: { state: 'ended', recurringItemId: item.id, resolution: { ids: [item.id], by: 'operator', note: 'verified' } },
  });
  expect(openSubscription({ ...input, subscriber: closed, nowMs: feb + 2 })).toBeTruthy();
});

it('keeps conflicting ids from a committed row when the scan checkpoint is replayed', () => {
  const customers = [live().subscriber];
  const scan = startScan(input.account, now);
  const first = scanPayments(scan, { items: [{ ...row(), recurringItemIds: [other.id] }], complete: true }, customers, [], feb);
  const saved = first.writes.filter(w => w.type === 'pending');
  const replay = scanPayments(scan, { items: [row()], complete: true }, customers, saved, feb + 1);
  const pending = replay.writes.find(w => w.type === 'pending')!;
  const writes = decidePayment(pending, customers, row(), null, feb + 2, policy);
  expect(writes.find(w => w.type === 'payment')).toMatchObject({
    evidence: { recurringItemIds: [other.id, item.id] }, disposition: { status: 'held', hold: { reason: 'unclear' } },
  });
});

it('tracks matching active items even before the create timeout', () => {
  const { subscriber, read } = activate();
  const early = recheck(subscriber, read, [item, other], now + 1);
  expect(early.subscriber.subscriptions[0].order).toMatchObject({ state: 'unresolved', observedIds: [item.id, other.id] });
  const erased = requestErasure({ ...input, subscriber: early.subscriber, nowMs: now + DAY }, policy)!;
  expect(quiet(recheck(erased.subscriber, read, [], now + DAY))).toBe(false);
});

it.each([false, true])('cancels an order answered after its subscription ended (new subscription: %s)', resubscribed => {
  const { subscriber, read, attempt } = activate();
  const late = feb + 10 * DAY;
  const gone = recheck(subscriber, read, [], late).subscriber;
  expect(gone.subscriptions[0]).toMatchObject({ status: 'ended', stop: null, order: { state: 'unresolved' } });
  const opened = openSubscription({ ...input, orderId: 'second', subscriber: gone, nowMs: late });
  expect(opened).not.toBeNull();
  const before = resubscribed ? opened!.subscriber : gone;
  const answer = orderAnswer(before, attempt!, providerOk({ recurringItemId: item.id }), late + 1, policy);
  expect(answer.subscriber.subscriptions[0]).toMatchObject({
    status: 'ended',
    stop: { by: 'system', reason: 'late order' },
    order: { state: 'exists', recurringItemId: item.id, retryAtMs: late + 1 },
  });
  const both = { ...read, checkouts: [...read.checkouts, opened!.checkout] };
  const cancel = recheck(answer.subscriber, both, [item], late + 2).attempt;
  expect(cancel).toMatchObject({ operation: 'cancel_order', terms: { recurringItemId: item.id } });
});
