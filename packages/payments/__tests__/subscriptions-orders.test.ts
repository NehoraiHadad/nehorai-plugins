import { it, expect } from 'vitest';
import {
  canSendCreate,
  checkSubscriber,
  israelTime,
  openSubscription,
  orderAnswer,
  periodAt,
  periodEnd,
  requestCancel,
  requestErasure,
  retryOrder,
  scheduleFor,
} from '../src/core/index.js';
import { HOUR, DAY } from '../src/core/periods.js';
import { providerError, providerOk } from '../src/types/provider-result.js';
import { activate, live, now, feb, input, policy, item, recheck } from './subscriptions-fixture.js';

it.each([28, 29, 30, 31])('anchors December %i across year end', (day) => {
  const schedule = scheduleFor(israelTime(`2027-12-${day}`));
  expect(schedule).toEqual(day === 28 ? { anchorDay: 28, period1Start: '2028-01-28' } : { anchorDay: 1, period1Start: '2028-02-01' });
  for (let i = 0; i < 15; i++) {
    const end = periodEnd(schedule, i);
    expect(periodAt(schedule, end - 1)).toBe(i);
    expect(periodAt(schedule, end)).toBe(i + 1);
  }
});
it.each([
  ['2026-03-27', '2026-03-26T22:00Z', 23],
  ['2026-10-25', '2026-10-24T21:00Z', 25],
] as const)('midnight and morning on %s', (date, utc, hours) => {
  const start = israelTime(date);
  expect(start).toBe(Date.parse(utc));
  expect(israelTime(date, 540) - start).toBe((hours - 15) * HOUR);
  expect(israelTime(date, 570) - start).toBe((hours - 14.5) * HOUR);
});
it('serializes purchase with deletion, freezes terms and grants period zero only once', () => {
  const { opened, subscriber, attempt, writes, read } = activate();
  expect(opened.writes.map((r) => r.type)).toEqual(['subscriber', 'checkout', 'attempt']);
  expect(opened.checkout.order).toMatchObject({ kind: 'subscription_first', latePayment: 'hold' });
  expect(openSubscription({ ...input, subscriber })).toBeNull();
  expect(openSubscription({ ...input, salesEnabled: false })).toBeNull();
  expect(subscriber.subscriptions[0]).toMatchObject({
    status: 'live',
    paidEndMs: feb,
    entitledUntilMs: feb,
    order: {
      state: 'creating',
      quietAfterMs: now + 125000,
      terms: { reference: item.description, dateStart: '2026-02-15', paymentMethodId: 'card' },
    },
  });
  expect(attempt!.id).toBe(item.description + '#create1');
  expect(writes.filter((r) => r.type === 'effect').map((e) => e.task.kind)).toEqual(['period_paid', 'entitlement']);
  expect(checkSubscriber(subscriber, read, now, policy).writes).toHaveLength(1);
  expect(canSendCreate(subscriber, attempt!, now + 59999)).toBe(true);
  expect(canSendCreate(subscriber, attempt!, now + 60000)).toBe(false);
  expect(canSendCreate(subscriber, { ...attempt!, id: 'other' }, now)).toBe(false);
  const erased = requestErasure({ ...input, subscriber }, policy)!.subscriber;
  expect(canSendCreate(erased, attempt!, now)).toBe(false);
  expect(openSubscription({ ...input, subscriber: erased })).toBeNull();
  const raced = checkSubscriber(requestErasure({ ...input, subscriber: opened.subscriber }, policy)!.subscriber, read, now, policy);
  expect(raced.subscriber.owed[0].kind).toBe('refund');
  expect(raced.subscriber.subscriptions[0].endedReason).toBe('erased');
  expect(raced.writes.some((r) => r.type === 'effect' && r.task.kind === 'period_paid')).toBe(false);
});
it('a missing method buys one period and keeps the end due', () => {
  const { subscriber, read, attempt, writes } = activate(null);
  expect(attempt).toBeNull();
  expect(writes.some((r) => r.type === 'effect' && r.task.kind === 'alert')).toBe(true);
  expect(subscriber.nextCheckAtMs).toBe(feb);
  expect(checkSubscriber(subscriber, read, feb, policy).subscriber.subscriptions[0].status).toBe('ended');
});
it.each(['not_sent', 'unauthorized'] as const)('backs off %s without changing the reference', (kind) => {
  let { subscriber, attempt, read } = activate();
  let at = now;
  for (const delay of [HOUR, 6 * HOUR, DAY]) {
    const next = orderAnswer(subscriber, attempt!, providerError(kind, 'failed'), at, policy);
    expect(next.subscriber.subscriptions[0].order?.retryAtMs).toBe(at + delay);
    expect(checkSubscriber(next.subscriber, read, at + delay - 1, policy).attempt).toBeNull();
    at += delay;
    ({ subscriber, attempt } = checkSubscriber(next.subscriber, read, at, policy));
    expect(attempt!.terms.reference).toBe(item.description);
  }
});
it('invalid requests wait for an operator and never create on the start date', () => {
  const { subscriber, attempt, read } = activate();
  const { subscriber: failed, writes } = orderAnswer(subscriber, attempt!, providerError('invalid_request', 'bad'), now, policy);
  expect(failed.subscriptions[0].order?.state).toBe('not_created');
  expect(checkSubscriber(failed, read, now + DAY, policy).attempt).toBeNull();
  const wanted = retryOrder(
    failed,
    writes.find((r) => r.type === 'attempt')!,
    now
  )!.subscriber;
  expect(checkSubscriber(wanted, read, feb, policy).attempt).toBeNull();
  for (const s of [failed, wanted]) expect(requestCancel(s, 1, 'user', 'stop', now, policy)!.subscriber.subscriptions[0].order?.state).toBe('never');
});
it('keeps a lost create through absence, deletion and a late binding', () => {
  const { subscriber, read } = activate();
  const lost = recheck(subscriber, read, [], now + 60000).subscriber;
  expect(lost.subscriptions[0].order?.state).toBe('unresolved');
  const erased = requestErasure({ ...input, subscriber: lost, nowMs: now + 60001 }, policy)!.subscriber;
  const early = recheck(erased, read, [], now + 125000);
  expect(early.subscriber.nextCheckAtMs).toBe(now + 125001);
  const quiet = recheck(early.subscriber, read, [], now + 125001);
  expect(quiet.writes.some((r) => r.type === 'effect' && r.task.kind === 'provider_quiet')).toBe(true);
  expect(quiet.attempt).toBeNull();
  read.quietEmitted = true;
  const later = recheck(quiet.subscriber, read, [{ ...item, description: item.description + 'x' }], feb + 36 * DAY);
  expect(later.subscriber.subscriptions[0].order?.nextReadAtMs).toBe(feb + 43 * DAY);
  expect(later.subscriber.nextCheckAtMs).toBe(feb + 37 * DAY);
  expect(later.subscriber.subscriptions[0].status).toBe('ended');
  expect(later.writes.some((r) => r.type === 'effect' && r.task.kind === 'alert' && r.task.alert.reason === 'order_unexpected')).toBe(true);
  const bound = recheck(later.subscriber, read, [item], feb + 43 * DAY);
  expect(bound.attempt?.operation).toBe('cancel_order');
  expect(bound.relistFromMs).toBe(now);
});
it.each([{ amountMinor: 1 }, { quantity: 2 }, { currency: 'USD' }, { dateStart: '2026-02-14T20:59:59Z' }])(
  'binds but flags changed terms %j',
  (fields) => {
    const { subscriber, read } = live();
    expect(recheck(subscriber, read, [{ ...item, ...fields }]).subscriber.subscriptions[0].order?.termsMismatch).toBe(true);
    expect(recheck(subscriber, read, [{ ...item, currency: null }]).subscriber.subscriptions[0].order?.termsMismatch).toBe(false);
  }
);
it.each([undefined, 'customer' as const])('only a terminal read ends billing (canceled by %s)', (canceledBy) => {
  const { subscriber, read } = live();
  expect(subscriber.subscriptions[0].entitledUntilMs).toBe(feb + 3 * DAY);
  const ended = recheck(subscriber, read, [{ ...item, canceledBy, status: 'ended' }]);
  expect(ended.subscriber.subscriptions[0]).toMatchObject({
    stop: { by: canceledBy ? 'customer_at_provider' : 'system' },
    entitledUntilMs: feb,
    status: 'live',
  });
  expect(ended.subscriber.nextCheckAtMs).toBe(feb);
  expect(ended.attempt).toBeNull();
});
it.each([providerOk({}), providerError('unknown_outcome', 'lost')])('confirms cancellation only by read', (answer) => {
  const { subscriber, read } = live();
  const stopped = requestCancel(subscriber, 1, 'user', 'stop', now, policy)!.subscriber;
  const { subscriber: s, attempt } = checkSubscriber(stopped, read, now, policy);
  expect(attempt?.operation).toBe('cancel_order');
  const sent = orderAnswer(s, attempt!, answer, now, policy);
  expect(sent.subscriber.subscriptions[0].order?.state).toBe('exists');
  read.attempts.push(sent.writes.find((r) => r.type === 'attempt')!);
  const confirmed = recheck(sent.subscriber, read, [{ ...item, status: 'canceled', providerStatus: 9 }]);
  expect(confirmed.writes.find((r) => r.type === 'attempt')?.state).toBe('succeeded');
  expect(confirmed.subscriber.subscriptions[0].stop?.atMs).toBe(now);
});
it('stops only after the unpaid deadline and waits for confirmation', () => {
  const { subscriber, read } = live();
  const at = feb + 10 * DAY;
  expect(recheck(subscriber, read, [item], at).attempt).toBeNull();
  const result = recheck(subscriber, read, [item], at + 1);
  expect(result.attempt?.operation).toBe('cancel_order');
  expect(recheck(result.subscriber, read, [{ ...item, status: 'ended' }], at + 2).subscriber.subscriptions[0].endedReason).toBe('unpaid');
});
it('withdraws ownership when the bound id belongs to a different description', () => {
  const { subscriber, read } = live();
  const stopped = requestCancel(subscriber, 1, 'user', 'stop', now, policy)!.subscriber;
  const result = recheck(stopped, read, [{ ...item, description: 'other' }]);
  expect(result.attempt).toBeNull();
  expect(result.subscriber.subscriptions[0].order).toMatchObject({ state: 'unresolved', recurringItemId: null });
});
it.each(['not_sent', 'unauthorized', 'invalid_request'] as const)('handles cancellation error %s', (kind) => {
  const { subscriber, read } = live();
  const stop = requestCancel(subscriber, 1, 'user', 'stop', now, policy)!.subscriber;
  const started = checkSubscriber(stop, read, now, policy);
  const failed = orderAnswer(started.subscriber, started.attempt!, providerError(kind, 'no'), now, policy);
  const manual = kind === 'invalid_request';
  expect(failed.subscriber.subscriptions[0].order?.retryAtMs).toBe(manual ? null : now + HOUR);
  expect(failed.writes.some((r) => r.type === 'effect' && r.task.kind === 'alert')).toBe(manual);
  if (manual)
    expect(
      retryOrder(
        failed.subscriber,
        failed.writes.find((r) => r.type === 'attempt')!,
        now
      )?.subscriber.subscriptions[0].order?.retryAtMs
    ).toBe(now);
});
it('permits another subscription only after an unresolved create is quiet and the period ended', () => {
  const { subscriber, read } = activate();
  const lost = recheck(subscriber, read, [], feb).subscriber;
  expect(lost.subscriptions[0].status).toBe('ended');
  const quiet = lost.subscriptions[0].order!.quietAfterMs!;
  const next = { ...input, subscriber: lost, orderId: 'second' };
  expect(openSubscription({ ...next, nowMs: quiet })).toBeNull();
  expect(openSubscription({ ...next, nowMs: feb })?.subscriber.subscriptions[1].sequence).toBe(2);
});

const alerts = (result: ReturnType<typeof recheck>) =>
  result.writes.flatMap((w) => w.type === 'effect' && w.task.kind === 'alert' ? [w.task.alert.reason] : []);

it.each(['order_unexpected', 'order_unresolved'])('reports %s only once across daily reads', (reason) => {
  const { subscriber, read } = live();
  const extra = { ...item, id: 'extra', description: reason === 'order_unexpected' ? 'other' : item.description };
  const first = recheck(subscriber, read, [item, extra]);
  expect(alerts(first)).toContain(reason);
  expect(alerts(recheck(first.subscriber, read, [extra, item], now + DAY))).toEqual([]);
});

it('reports a missing known order once strictly after a day without confirming a stop', () => {
  const { subscriber, read } = live();
  const stopped = requestCancel(subscriber, 1, 'user', 'stop', now, policy)!;
  const early = recheck(stopped.subscriber, read, [], now + DAY);
  expect(alerts(early)).toEqual([]);
  const late = recheck(early.subscriber, read, [], now + DAY + 1);
  expect(alerts(late)).toEqual(['order_missing']);
  expect(late.subscriber.subscriptions[0].order?.state).toBe('exists');
  expect(alerts(recheck(late.subscriber, read, [], now + 2 * DAY))).toEqual([]);
});

it('uses the recorded time and alerts when the first payment has no instant', () => {
  const { opened, read } = activate();
  read.facts[0].payment.date = null;
  const result = checkSubscriber(opened.subscriber, read, now + DAY, policy);
  expect(result.subscriber.subscriptions[0].schedule).toEqual(scheduleFor(now));
  expect(alerts(result)).toEqual(['first_payment_time_missing']);
});
