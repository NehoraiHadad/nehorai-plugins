import { activeBinding, agreementEnded, agreementMayBill, blocksBillingClearance, observedIds } from './order-review.js';
import { normalizePayment, fullyReversed } from './reversals.js';
import { cancelCheckout, openCheckout, type OpenCheckoutInput } from './checkout.js';
import { alertEffect, newEffect, periodPaidId, subscriptionIds } from './effects.js';
import { accountOf } from './storage.js';
import { DAY, HOUR, instant, periodEnd, scheduleFor } from './periods.js';
import { paymentKey, type Alert, type Checkout, type PaymentFact, type PaymentsRecord, type ProviderAccount } from './records.js';
import type { Agreement, OrderTerms, Owed, Plan, StandingOrder, Stop, Subscriber, Subscription, SubscriptionPolicy } from './subscriptions.js';

interface Subject {
  app: string;
  account: ProviderAccount;
  subjectId: string;
  subscriber: Subscriber | null;
  nowMs: number;
}

function empty({ app, account, subjectId }: Subject): Subscriber {
  return { type: 'subscriber', id: subjectId, app, account, version: 0, subscriptions: [], erasedAtMs: null, owed: [], orderAlerts: [], nextCheckAtMs: null };
}

export function edit(before: Subscriber) {
  const subscriber = structuredClone(before);
  subscriber.version++;
  return { subscriber, writes: [subscriber] as PaymentsRecord[] };
}

export type Change = ReturnType<typeof edit>;

export function due(s: Subscriber, at: number | null) {
  if (at !== null) s.nextCheckAtMs = Math.min(s.nextCheckAtMs ?? at, at);
}

export function alert(change: Change, reason: Alert['reason'], detail: string, now: number, sub?: Subscription, paymentId: string | null = null) {
  const { subscriber: s, writes } = change;
  const ids = sub ? subscriptionIds(sub) : {};
  writes.push(alertEffect(`sub:${s.id}:${s.version}:${writes.length}`, { ...ids, subjectId: s.id, reason, detail, checkoutId: null, paymentId }, now));
}

export function owe(change: Change, sub: Subscription, paymentKey: string, kind: Owed['kind'], reason: string, openedAtMs: number, paymentId: string | null = null) {
  const { subscriber: s, writes } = change;
  s.owed.push({ paymentKey, kind, reason, openedAtMs, resolution: null });
  due(s, openedAtMs + DAY);
  // A late payment or grant already needs an alert. Carry the obligation on that same effect.
  writes.push(alertEffect(`owed:${kind}:${paymentKey}`, {
    ...subscriptionIds(sub), subjectId: s.id, paymentKey, owedKind: kind,
    reason: kind === 'late_grant' ? 'late_grant' : paymentId !== null ? 'payment_held' : 'owed',
    detail: reason, checkoutId: null, paymentId,
  }, openedAtMs));
}

export function resolveOwed(before: Subscriber, paymentKey: string, kind: Exclude<Owed['kind'], 'refund'>, resolution: NonNullable<Owed['resolution']>) {
  if (kind !== 'late_grant' && kind !== 'superseded') return null;
  const change = edit(before);
  const entry = change.subscriber.owed.find((o) => o.paymentKey === paymentKey && o.kind === kind && !o.resolution);
  if (!entry) return null;
  entry.resolution = resolution;
  due(change.subscriber, resolution.atMs);
  return change;
}

export function openSubscription(
  input: Subject & Pick<OpenCheckoutInput, 'validForMs' | 'policy'> & { plan: Plan; orderId: string; salesEnabled: boolean; agreement?: Agreement }
) {
  const { subjectId, account, app, nowMs, orderId, plan } = input;
  const before = input.subscriber ?? empty(input);
  if (
    !input.salesEnabled ||
    before.erasedAtMs !== null ||
    before.subscriptions.some((sub) => sub.status !== 'ended') ||
    before.subscriptions.some((sub) => blocksBillingClearance(before, sub, nowMs))
  )
    return null;
  const { amountMinor, currency, details } = plan;
  const opened = openCheckout({
    app,
    account,
    nowMs,
    validForMs: input.validForMs,
    policy: input.policy,
    latest: null,
    order: { id: orderId, kind: 'subscription_first', subjectId, amountMinor, currency, details, latePayment: 'hold' },
  });
  if (opened.status !== 'open') return null;
  const { subscriber } = edit(before);
  subscriber.subscriptions.push({
    sequence: subscriber.subscriptions.length + 1,
    account,
    status: 'awaiting_first_payment',
    endedReason: null,
    plan,
    firstCheckoutId: opened.checkout.id,
    customerId: null,
    paymentMethodId: null,
    schedule: null,
    periods: [],
    paidEndMs: null,
    entitledUntilMs: null,
    order: null,
    ...(input.agreement && { agreement: input.agreement }),
    stop: null,
  });
  if (input.agreement) {
    // The agreement's own reads decide its first page. The checkout sweep never looks at it.
    opened.checkout.nextCheckAtMs = null;
    due(subscriber, input.agreement.nextReadAtMs);
  } else due(subscriber, Math.min(nowMs + HOUR, opened.checkout.nextCheckAtMs!));
  return { ...opened, subscriber, writes: [subscriber, ...opened.writes] };
}

export function publish(change: Change, sub: Subscription, now: number, policy: SubscriptionPolicy) {
  const { subscriber: s, writes } = change;
  const { order, agreement } = sub;
  if ((!order && !agreement) || sub.status !== 'live') return;
  const renews = agreement ? agreementMayBill(agreement) : activeBinding(order!) && !order!.termsMismatch;
  const expected = renews && !sub.stop;
  const reversed = sub.periods.at(-1)?.reversedAtMs;
  const until = reversed !== undefined && reversed < sub.paidEndMs! ? reversed : sub.paidEndMs! + (expected ? policy.graceDays * DAY : 0);
  if (sub.entitledUntilMs !== until) {
    sub.entitledUntilMs = until;
    writes.push(
      newEffect(
        `entitlement:${s.id}:${sub.sequence}:${s.version}`,
        { kind: 'entitlement', subjectId: s.id, sequence: sub.sequence, version: s.version, entitledUntilMs: until },
        now
      )
    );
  }
  const over = agreement
    ? agreementEnded(agreement)
    : !activeBinding(order!) && ['never', 'not_created', 'unresolved', 'ended'].includes(order!.state);
  if (over) {
    if (now < until) due(s, until);
    else {
      sub.status = 'ended';
      sub.endedReason = s.erasedAtMs !== null ? 'erased' : stopCause(sub.stop) === 'unpaid' ? 'unpaid' : 'stopped';
    }
  }
}

export function grant(change: Change, sub: Subscription, key: string, index: number, now: number) {
  const { subscriber: s, writes } = change;
  if (sub.entitledUntilMs !== null && now >= sub.entitledUntilMs) {
    owe(change, sub, key, 'late_grant', 'entitlement lapsed', now);
  }
  sub.periods.push({ index, paymentKey: key, admittedAtMs: now });
  sub.paidEndMs = periodEnd(sub.schedule!, index);
  writes.push(
    newEffect(
      periodPaidId(key),
      { kind: 'period_paid', subjectId: s.id, sequence: sub.sequence, period: index, paymentKey: key, plan: sub.plan },
      now
    )
  );
}

export function stop(sub: Subscription, reason: Stop) {
  const alreadyStopped = !!sub.stop;
  // Keep the first stop time, which decides what later charges owe, and mark the withdrawal.
  if (sub.resume) sub.stop = { ...reason, atMs: sub.stop!.atMs, withdrawnAtMs: reason.atMs };
  else if (reason.by === 'admin' && sub.stop?.by === 'user') sub.stop = { ...reason, atMs: sub.stop.atMs };
  if (sub.resume) sub.resume = null;
  sub.stop ??= reason;
  if (sub.agreement && agreementMayBill(sub.agreement)) sub.agreement.cancelAtMs ??= reason.atMs;
  const order = sub.order;
  if (!order) return;
  if (order.state === 'wanted' || order.state === 'not_created') {
    order.state = 'never';
    order.retryAtMs = null;
  }
  if (!alreadyStopped && activeBinding(order) && order.retryAtMs === null) order.retryAtMs = reason.atMs;
}

/** The whole payment of a delivered period went back. True when that stops the subscription: it was the latest one. */
export function periodReversed(sub: Subscription, paymentKey: string, atMs: number, now: number): boolean {
  const period = sub.periods.find((p) => p.paymentKey === paymentKey);
  if (!period || period.reversedAtMs !== undefined) return false;
  const latest = period === sub.periods.at(-1);
  if (latest && sub.resume) sub.resume = null;
  period.reversedAtMs = atMs;
  if (sub.status !== 'live' || !latest || atMs >= sub.paidEndMs!) return false;
  stop(sub, { by: 'system', reason: STOP_REASONS.reversed, atMs: now });
  return true;
}

/** Why the core itself stopped a subscription, where the reason means more than "it ended". */
export const STOP_REASONS = { unpaid: 'unpaid', reversed: 'reversed', late_order: 'late order' } as const;
export type StopCause = keyof typeof STOP_REASONS;

export function stopCause(stop: Stop | null): StopCause | null {
  if (stop?.by !== 'system') return null;
  return (Object.keys(STOP_REASONS) as StopCause[]).find((cause) => STOP_REASONS[cause] === stop.reason) ?? null;
}

/** When the stop in force was made: a cancel after a withdrawn resume keeps the first stop's `atMs`. */
export const stoppedAtMs = (stop: Stop) => stop.withdrawnAtMs ?? stop.atMs;

export function stopUnpaid(change: Change, sub: Subscription, what: string, now: number) {
  stop(sub, { by: 'system', reason: STOP_REASONS.unpaid, atMs: now, paidEndMs: sub.paidEndMs! });
  alert(change, 'order_failed', `Unpaid ${what}`, now, sub);
}

/** Stopped only for non-payment. A renewal charged before it may still turn up. */
export const stoppedUnpaid = (s: Subscriber, sub: Subscription) => s.erasedAtMs === null && sub.status === 'live' && stopCause(sub.stop) === 'unpaid';

/** A renewal was found since, and kept: the paid time that the unpaid stop judged has moved. */
export const paidAfterAll = (s: Subscriber, sub: Subscription) =>
  stoppedUnpaid(s, sub) && sub.stop!.paidEndMs !== undefined && sub.paidEndMs! > sub.stop!.paidEndMs && sub.periods.at(-1)?.reversedAtMs === undefined;

/** Take such a stop back. Only while no cancellation can have reached the provider. */
export function withdrawUnpaid(s: Subscriber, sub: Subscription) {
  if (!paidAfterAll(s, sub)) return;
  sub.stop = null;
  if (sub.agreement) sub.agreement.cancelAtMs = null;
  if (sub.order) sub.order.retryAtMs = null;
}

function stopAndPublish(change: Change, sub: Subscription, reason: Stop, policy: SubscriptionPolicy) {
  stop(sub, reason);
  due(change.subscriber, reason.atMs);
  publish(change, sub, reason.atMs, policy);
}

export function resolveOrder(before: Subscriber, sequence: number, ids: string[], by: string, note: string, now: number, policy: SubscriptionPolicy) {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  const order = sub?.order;
  if (!order || !by.trim() || !note.trim()) return null;
  const pending = order.state === 'exists' && order.missing && order.recurringItemId
    ? [order.recurringItemId]
    : order.state === 'unresolved' ? observedIds(before, order) : [];
  if (!pending.length || pending.length !== ids.length || !pending.every(id => ids.includes(id))) return null;
  order.retryAtMs = null;
  order.resolution = { ids: pending, by, note, atMs: now };
  order.observedIds = [];
  order.state = 'ended';
  order.nextReadAtMs = null;
  stopAndPublish(change, sub, { by: 'admin', reason: note, atMs: now }, policy);
  return change;
}

export function canResume(s: Subscriber, sub: Subscription, now: number): boolean {
  const last = sub.periods.at(-1);
  return s.erasedAtMs === null && sub.status === 'live' && sub.stop?.by === 'user' && !sub.resume &&
    !!last && last.reversedAtMs === undefined && !!sub.schedule && !!sub.customerId &&
    !!sub.order?.terms && !sub.order.resolution && sub.paidEndMs !== null && now < sub.paidEndMs - HOUR;
}

export function requestResume(before: Subscriber, sequence: number, now: number, policy: SubscriptionPolicy) {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  if (!sub || !canResume(before, sub, now)) return null;
  sub.resume = { atMs: now };
  due(change.subscriber, now);
  publish(change, sub, now, policy);
  return change;
}

/**
 * Whether to offer the customer a cancel. Also before the first grant, once the provider may charge under
 * the agreement. A page nobody approved needs none: it expires.
 */
export function canCancel(sub: Subscription): boolean {
  if (sub.status === 'ended' || (sub.stop && !sub.resume)) return false;
  return sub.status === 'live' || (!!sub.agreement && agreementMayBill(sub.agreement));
}

export function requestCancel(before: Subscriber, sequence: number, by: 'user' | 'admin', reason: string, now: number, policy: SubscriptionPolicy) {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  if (!sub || sub.status === 'ended') return null;
  if (sub.stop && !sub.resume && !(by === 'admin' && sub.stop.by === 'user')) return null;
  stopAndPublish(change, sub, { by, reason, atMs: now }, policy);
  return change;
}

/** Call only after the durable grant barrier is in place. */
export function requestErasure(input: Subject, policy: SubscriptionPolicy) {
  const change = edit(input.subscriber ?? empty(input));
  const s = change.subscriber;
  if (s.erasedAtMs !== null) return null;
  s.erasedAtMs = input.nowMs;
  due(s, input.nowMs);
  for (const sub of s.subscriptions) stopAndPublish(change, sub, { by: 'erasure', reason: 'erased', atMs: input.nowMs }, policy);
  return change;
}

export function cancelFirst(change: Change, checkout: Checkout, now: number) {
  const canceled = cancelCheckout(checkout, now);
  if (canceled.status !== 'canceled') return checkout;
  change.writes.push(...canceled.writes);
  return canceled.checkout;
}

export function firstPayment(change: Change, sub: Subscription, checkout: Checkout, facts: PaymentFact[], now: number) {
  const { subscriber: s, writes } = change;
  if (
    checkout.payments.some(
      (p) =>
        p.decision === 'held' &&
        facts.some((f) => f.payment.paymentId === p.payment.paymentId && f.disposition.status === 'held' && !f.disposition.hold.resolution)
    )
  )
    due(s, now + DAY);
  if (sub.status !== 'awaiting_first_payment') return;
  if (checkout.state === 'open' || checkout.state === 'opening') {
    if (sub.stop) checkout = cancelFirst(change, checkout, now);
    if (checkout.state !== 'closed') {
      due(s, Math.min(checkout.nextCheckAtMs ?? now + HOUR, now + HOUR));
      return;
    }
  }
  if (checkout.state === 'closed') {
    sub.status = 'ended';
    sub.endedReason = 'not_paid';
    return;
  }
  const key = paymentKey(accountOf(s, sub), checkout.winningPaymentId!);
  const fact = facts.find((f) => f.id === key)!;
  writes.push({ ...normalizePayment(fact), version: fact.version + 1, subscription: { subjectId: s.id, sequence: sub.sequence, period: 0 } });
  if (fullyReversed(fact)) {
    sub.status = 'ended';
    sub.endedReason = 'reversed';
    return;
  }
  const { customerId, paymentMethodId, date } = fact.payment;
  sub.customerId = customerId;
  sub.paymentMethodId = paymentMethodId;
  if (s.erasedAtMs !== null) {
    sub.status = 'ended';
    sub.endedReason = 'erased';
    owe(change, sub, key, 'refund', 'erased before activation', now);
    return;
  }
  const paidAt = instant(date);
  if (paidAt === null) alert(change, 'first_payment_time_missing', key, now, sub, fact.payment.paymentId);
  sub.status = 'live';
  sub.schedule = scheduleFor(paidAt ?? fact.recordedAtMs);
  grant(change, sub, key, 0, now);
  const { amountMinor, currency } = sub.plan;
  const terms =
    customerId && paymentMethodId && !sub.stop
      ? {
          reference: `${s.app}:sub:${s.id}.${sub.sequence}`,
          customerId,
          paymentMethodId,
          amountMinor,
          currency,
          quantity: 1,
          dateStart: sub.schedule.period1Start,
        }
      : null;
  if (!customerId || !paymentMethodId) alert(change, 'order_failed', `No saved method or customer for ${key}`, now, sub);
  sub.order = newOrder(terms, now);
}

export function newOrder(terms: OrderTerms | null, now: number): StandingOrder {
  return {
    terms,
    state: terms ? 'wanted' : 'never',
    attemptKeys: [],
    recurringItemId: null,
    status: 'unknown',
    providerStatus: null,
    statusReadAtMs: null,
    termsMismatch: false,
    observedIds: [],
    quietAfterMs: null,
    nextReadAtMs: null,
    retryAtMs: terms ? now : null,
  };
}
