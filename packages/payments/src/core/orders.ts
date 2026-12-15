import { recurringMayBill } from '../types/provider-result.js';
import { recordAnswer } from './checkout.js';
import { newEffect } from './effects.js';
import { alert, due, edit, firstPayment, publish, stop, type Change } from './lifecycle.js';
import { DAY, HOUR, instant, israelDate, israelTime, nextMorning } from './periods.js';
import type { Checkout, PaymentFact, ProviderAttempt } from './records.js';
import type { RecurringItem, StandingOrder, Subscriber, Subscription, SubscriptionPolicy, SubscriptionProvider } from './subscriptions.js';

export interface OrderRead {
  customerId: string;
  items: RecurringItem[];
  readAtMs: number;
}

export interface SubscriberRead {
  checkouts: Checkout[];
  facts: PaymentFact[];
  attempts: ProviderAttempt[];
  orders: OrderRead[];
  quietEmitted: boolean;
}

function mismatch(order: StandingOrder, item: RecurringItem) {
  const terms = order.terms!;
  const start = instant(item.dateStart);
  return (
    (item.amountMinor !== null && item.amountMinor !== terms.amountMinor) ||
    (item.currency !== null && item.currency !== terms.currency) ||
    (item.quantity !== null && item.quantity !== terms.quantity) ||
    (item.dateStart !== null && (start === null || israelDate(start) !== terms.dateStart))
  );
}

function resolveAttempts(change: Change, order: StandingOrder, attempts: ProviderAttempt[], now: number) {
  for (const a of attempts) {
    if (!order.attemptKeys.includes(a.id) || (a.state !== 'sent' && a.state !== 'unknown')) continue;
    const succeeded = a.operation === 'create_order' || order.state === 'ended';
    // An interrupted cancel may never have left. Only a fresh active read permits another.
    if (!succeeded) order.retryAtMs = now + DAY;
    change.writes.push({
      ...a,
      version: a.version + 1,
      state: succeeded ? 'succeeded' : 'failed',
      answeredAtMs: now,
      providerIds: { ...a.providerIds, recurringItemId: order.recurringItemId! },
    });
  }
}

function alertItem(change: Change, reason: 'order_missing' | 'order_unexpected' | 'order_unresolved', id: string, now: number, sub?: Subscription) {
  const key = `${reason}:${id}`;
  const alerts = change.subscriber.orderAlerts;
  if (alerts.includes(key)) return;
  alerts.push(key);
  alert(change, reason, id, now, sub);
}

function observe(change: Change, sub: Subscription, read: OrderRead, attempts: ProviderAttempt[], now: number) {
  const order = sub.order!;
  const { reference } = order.terms!;
  if (order.statusReadAtMs !== null && read.readAtMs < order.statusReadAtMs) return;
  const matches = read.items.filter((i) => i.description === reference);
  const bound = order.recurringItemId;
  const listed = read.items.find((i) => i.id === bound);
  if (bound && !listed) {
    const create = [...attempts].reverse().find((a) => a.operation === 'create_order' && order.attemptKeys.includes(a.id));
    if (create && read.readAtMs > create.sentAtMs + DAY) alertItem(change, 'order_missing', bound, now, sub);
  }
  if (matches.length > 1 || (listed && listed.description !== reference)) {
    for (const item of matches) alertItem(change, 'order_unresolved', item.id, now, sub);
    if (listed && listed.description !== reference) alertItem(change, 'order_unresolved', listed.id, now, sub);
    order.state = 'unresolved';
    order.recurringItemId = null;
    order.retryAtMs = null;
    return;
  }
  if (matches.length !== 1) return;
  const item = matches[0];
  if (order.recurringItemId !== null && item.id !== order.recurringItemId) {
    alertItem(change, 'order_unexpected', item.id, now, sub);
    return;
  }
  const binding = order.state === 'unresolved';
  order.recurringItemId = item.id;
  order.status = item.status;
  order.providerStatus = item.providerStatus;
  order.statusReadAtMs = read.readAtMs;
  if (mismatch(order, item) && !order.termsMismatch) {
    order.termsMismatch = true;
    alert(change, 'terms_mismatch', reference, now, sub);
  }
  order.state = recurringMayBill(item.status) ? 'exists' : 'ended';
  // An order we never knew by the end of the paid time may bill nothing after it, whenever a worker noticed the end.
  // One that was known and became ambiguous keeps its stop.
  const known = attempts.some((a) => order.attemptKeys.includes(a.id) && a.providerIds.recurringItemId === item.id);
  const foundLate = binding && !known && now >= sub.paidEndMs!;
  const stoppedAtMs = foundLate ? sub.paidEndMs! : now;
  if (foundLate && sub.stop) sub.stop.atMs = Math.min(sub.stop.atMs, stoppedAtMs);
  resolveAttempts(change, order, attempts, now);
  if (order.state === 'ended') {
    order.retryAtMs = null;
    order.nextReadAtMs = null;
    if (!sub.stop) stop(sub, { by: item.providerStatus === 13 ? 'customer_at_sumit' : 'system', reason: 'order ended', atMs: stoppedAtMs });
  } else if (foundLate || (binding && (sub.stop || sub.status === 'ended'))) {
    stop(sub, { by: 'system', reason: 'late order', atMs: stoppedAtMs });
  }
}

function scheduleRead(order: StandingOrder, now: number) {
  if (order.state === 'unresolved') {
    const weekly = now >= israelTime(order.terms!.dateStart) + 35 * DAY;
    order.nextReadAtMs = now + (weekly ? 7 : 1) * DAY;
  } else if (order.state === 'exists') order.nextReadAtMs = nextMorning(now, 570);
}

function begin(change: Change, sub: Subscription, now: number, policy: SubscriptionPolicy) {
  const order = sub.order!;
  const create = order.state === 'wanted';
  const terms = order.terms!;
  order.retryAtMs = null;
  if (create && terms.dateStart <= israelDate(now)) {
    order.state = 'not_created';
    alert(change, 'order_failed', terms.reference, now, sub);
    return null;
  }
  const prefix = terms.reference + (create ? '#create' : '#cancel');
  const id = prefix + (order.attemptKeys.filter((key) => key.startsWith(prefix)).length + 1);
  order.attemptKeys.push(id);
  const sendBy = now + 60_000;
  if (create) {
    order.state = 'creating';
    order.quietAfterMs = sendBy + policy.requestTimeoutMs + policy.maxRunMs;
    order.nextReadAtMs = sendBy;
  } else order.nextReadAtMs = now;
  const attempt: ProviderAttempt = {
    type: 'attempt',
    id,
    account: change.subscriber.account,
    version: 1,
    operation: create ? 'create_order' : 'cancel_order',
    terms: create ? { ...terms, sendBy } : { recurringItemId: order.recurringItemId },
    state: 'sent',
    sentAtMs: now,
    answeredAtMs: null,
    providerIds: {},
    error: null,
  };
  change.writes.push(attempt);
  return attempt;
}

export function canSendCreate(s: Subscriber, attempt: ProviderAttempt, now: number) {
  return (
    s.erasedAtMs === null &&
    now < Number(attempt.terms.sendBy) &&
    s.subscriptions.some(
      (sub) =>
        sub.status === 'live' &&
        !sub.stop &&
        sub.order?.state === 'creating' &&
        sub.order.attemptKeys.at(-1) === attempt.id &&
        sub.order.terms!.dateStart > israelDate(now)
    )
  );
}

export function checkSubscriber(before: Subscriber, read: SubscriberRead, now: number, policy: SubscriptionPolicy, sendOrders = true) {
  const change = edit(before);
  const s = change.subscriber;
  s.nextCheckAtMs = null;
  let quiet = true;
  let attempt: ProviderAttempt | null = null;
  let relistFromMs: number | null = null;
  for (const { customerId, items } of read.orders) {
    for (const item of items) {
      if (!s.subscriptions.some((sub) => sub.customerId === customerId && sub.order?.terms?.reference === item.description))
        alertItem(change, 'order_unexpected', item.id, now);
    }
  }
  for (const sub of s.subscriptions) {
    const checkout = read.checkouts.find((c) => c.id === sub.firstCheckoutId)!;
    firstPayment(change, sub, checkout, read.facts, now);
    if (sub.status === 'awaiting_first_payment') quiet = false;
    const order = sub.order;
    if (!order) continue;
    const list = read.orders.find((r) => r.customerId === sub.customerId);
    if (order.state === 'creating' && now >= order.nextReadAtMs!) {
      order.state = 'unresolved';
      alert(change, 'order_unresolved', order.terms!.reference, now, sub);
    }
    if (order.state === 'unresolved' || order.state === 'exists') {
      const lost = order.state === 'unresolved';
      if (list) observe(change, sub, list, read.attempts, now);
      if (lost && order.recurringItemId !== null) {
        const created = read.attempts.find((a) => order.attemptKeys.includes(a.id) && a.operation === 'create_order')!;
        relistFromMs = Math.min(relistFromMs ?? now, created.sentAtMs);
      }
      if (list || order.nextReadAtMs! <= now) scheduleRead(order, now);
      if (order.state === 'exists' && sub.status === 'live' && !sub.stop && now > sub.paidEndMs! + policy.endUnpaidAfterDays * DAY) {
        stop(sub, { by: 'system', reason: 'unpaid', atMs: now });
        alert(change, 'order_failed', `Unpaid ${order.terms!.reference}`, now, sub);
      }
    }
    if (sendOrders && order.retryAtMs !== null && order.retryAtMs <= now && !attempt) attempt = begin(change, sub, now, policy);
    due(s, order.retryAtMs);
    due(s, order.nextReadAtMs);
    publish(change, sub, now, policy);
    if (['creating', 'exists', 'wanted'].includes(order.state)) quiet = false;
    if (order.quietAfterMs !== null && now <= order.quietAfterMs) {
      quiet = false;
      if (s.erasedAtMs !== null) due(s, order.quietAfterMs + 1);
    }
  }
  if (s.owed.some((o) => !o.resolution)) due(s, now + DAY);
  if (s.erasedAtMs !== null && !read.quietEmitted) {
    if (quiet) change.writes.push(newEffect(`provider_quiet:${s.id}`, { kind: 'provider_quiet', subjectId: s.id }, now));
    else due(s, now + DAY);
  }
  return { ...change, attempt, relistFromMs };
}

export function orderAnswer(
  before: Subscriber,
  attempt: ProviderAttempt,
  answer: Awaited<ReturnType<SubscriptionProvider['createOrder' | 'cancelOrder']>>,
  now: number,
  policy: SubscriptionPolicy
) {
  const change = edit(before);
  const s = change.subscriber;
  const sub = s.subscriptions.find((sub) => sub.order?.attemptKeys.at(-1) === attempt.id)!;
  const order = sub.order!;
  const create = attempt.operation === 'create_order';
  const answered = recordAnswer(attempt, answer, now);
  change.writes.push(answered);
  if (answer.ok || answered.state === 'unknown') {
    if (create) {
      order.state = answer.ok ? 'exists' : 'unresolved';
      if (answer.ok) order.recurringItemId = answer.value.recurringItemId;
      else alert(change, 'order_unresolved', attempt.id, now, sub);
      if (sub.stop && answer.ok) order.retryAtMs = now;
    } else answered.state = 'unknown';
    order.nextReadAtMs = now;
  } else if (answer.error.kind === 'not_sent' || answer.error.kind === 'unauthorized') {
    if (create) {
      order.state = sub.stop ? 'never' : 'wanted';
      order.nextReadAtMs = null;
    }
    const count = order.attemptKeys.filter((id) => id.includes(create ? '#create' : '#cancel')).length;
    if (order.state !== 'never') order.retryAtMs = now + (count === 1 ? HOUR : count === 2 ? 6 * HOUR : DAY);
  } else {
    if (create) {
      order.state = sub.stop ? 'never' : 'not_created';
      order.nextReadAtMs = null;
    }
    alert(change, 'order_failed', attempt.id, now, sub);
  }
  due(s, order.nextReadAtMs);
  due(s, order.retryAtMs);
  publish(change, sub, now, policy);
  return change;
}

export function retryOrder(before: Subscriber, failed: ProviderAttempt, now: number) {
  if (failed.error?.kind !== 'invalid_request') return null;
  const change = edit(before);
  const sub = change.subscriber.subscriptions.find((s) => s.order?.attemptKeys.at(-1) === failed.id);
  if (!sub) return null;
  const order = sub.order;
  if (order?.state === 'not_created' && sub.status === 'live' && !sub.stop) order.state = 'wanted';
  else if (order?.state !== 'exists' || !sub.stop) return null;
  order.retryAtMs = now;
  due(change.subscriber, now);
  return change;
}
