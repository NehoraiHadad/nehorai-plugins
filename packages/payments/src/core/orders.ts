import { alertItem, observe } from './observe.js';
import { planResume, refreshMethod, reviewItems, mustConfirmEnd } from './resume.js';
import { activeBinding, blocksBillingClearance, cancelMayHaveArrived, hasUnexpectedOrders, observedIds, pastMayBill, requestOverMs, SEND_WITHIN_MS } from './order-review.js';
import { recurringMayBill } from '../types/provider-result.js';
import { recordAnswer } from './checkout.js';
import { newEffect } from './effects.js';
import { alert, due, edit, firstPayment, publish, stop, STOP_REASONS, stoppedUnpaid, stopUnpaid, withdrawUnpaid, type Change } from './lifecycle.js';
import { accountOf, providerQuietId } from './storage.js';
import { DAY, HOUR, israelDate, israelTime, nextMorning } from './periods.js';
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
  activeMethod?: { customerId: string; id: string | null };
  /**
   * What the account's payment list has shown. Non-payment is concluded only after a complete list
   * covers the unpaid deadline and no renewal found for the subscription is still undecided: a renewal
   * charged in time but decided later must not find its order already cancelled. Only a renewal that
   * names the subscription's order counts; an unrelated payment of the same customer never blocks.
   */
  payments: { completeThroughMs: number; nextListAtMs: number; undecidedSequences: number[] };
}

function scheduleRead(order: StandingOrder, now: number) {
  if (activeBinding(order)) order.nextReadAtMs = nextMorning(now, 570);
  else if (order.state === 'unresolved') {
    const weekly = now >= israelTime(order.terms!.dateStart) + 35 * DAY;
    order.nextReadAtMs = now + (weekly ? 7 : 1) * DAY;
  }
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
  const sendBy = now + SEND_WITHIN_MS;
  if (create) {
    order.state = 'creating';
    order.quietAfterMs = now + requestOverMs(policy);
    order.nextReadAtMs = sendBy;
  } else order.nextReadAtMs = now;
  const attempt: ProviderAttempt = {
    type: 'attempt',
    id,
    account: accountOf(change.subscriber, sub),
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
        !pastMayBill(s, sub, now) &&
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
  let methodCustomerId: string | null = null;
  let attempt: ProviderAttempt | null = null;
  let relistFromMs: number | null = null;
  reviewItems(change, read, now);
  for (const sub of s.subscriptions) {
    if (sub.agreement) {
      // Its reads decide everything (agreements.ts). Here only time passes.
      publish(change, sub, now, policy);
      due(s, sub.agreement.nextReadAtMs);
      due(s, sub.agreement.cancelAtMs);
      if (sub.agreement.closedAtMs === null) quiet = false;
      continue;
    }
    const checkout = read.checkouts.find((c) => c.id === sub.firstCheckoutId)!;
    firstPayment(change, sub, checkout, read.facts, now);
    if (sub.status === 'awaiting_first_payment') quiet = false;
    if (!sub.order) continue;
    let order = sub.order;
    if (!order.observedIds) {
      const ids = new Set(observedIds(before, order));
      if (order.state === 'unresolved') {
        for (const attempt of read.attempts) {
          const id = attempt.providerIds.recurringItemId;
          if (id && order.attemptKeys.includes(attempt.id)) ids.add(id);
        }
      }
      order.observedIds = [...ids];
    }
    const list = read.orders.find((r) => r.customerId === sub.customerId);
    if (order.state === 'creating' && now >= order.nextReadAtMs!) {
      order.state = 'unresolved';
      alert(change, 'order_unresolved', order.terms!.reference, now, sub);
    }
    if (list && order.state === 'ended' && (order.statusReadAtMs === null || list.readAtMs >= order.statusReadAtMs)) {
      for (const item of list.items) {
        if (item.description === order.terms!.reference && recurringMayBill(item.status)) {
          alertItem(change, 'order_unexpected', item.id, now, sub);
        }
      }
    }
    if (list && mustConfirmEnd(sub)) {
      observe(change, sub, list, read.attempts, now);
      if (activeBinding(order)) order.retryAtMs = now;
    }
    const earlyMatch = order.state === 'creating' && list?.items.some(item => item.description === order.terms!.reference);
    if (earlyMatch || order.state === 'unresolved' || order.state === 'exists') {
      const lost = order.recurringItemId === null;
      if (list) observe(change, sub, list, read.attempts, now);
      if (lost && order.recurringItemId !== null) {
        const created = read.attempts.find((a) => order.attemptKeys.includes(a.id) && a.operation === 'create_order')!;
        relistFromMs = Math.min(relistFromMs ?? now, created.sentAtMs);
      }
      if (list || order.nextReadAtMs! <= now) scheduleRead(order, now);
      if (activeBinding(order) && stoppedUnpaid(s, sub) && !cancelMayHaveArrived(order, read.attempts, policy)) {
        withdrawUnpaid(s, sub);
        // A renewal charged before the stop turned up. Whether the stop still holds is not known yet.
        if (sub.stop && read.payments.undecidedSequences.includes(sub.sequence)) order.retryAtMs = Math.max(order.retryAtMs ?? 0, now + HOUR);
      }
      const unpaidAtMs = sub.paidEndMs! + policy.endUnpaidAfterDays * DAY;
      if (activeBinding(order) && sub.status === 'live' && !sub.stop && now > unpaidAtMs) {
        const { completeThroughMs, nextListAtMs, undecidedSequences } = read.payments;
        if (undecidedSequences.includes(sub.sequence)) due(s, now + HOUR);
        else if (completeThroughMs <= unpaidAtMs) due(s, Math.max(nextListAtMs, now));
        else {
          stopUnpaid(change, sub, order.terms!.reference, now);
        }
      }
    }
    const resuming = !!sub.resume;
    if (resuming) {
      methodCustomerId = planResume(change, sub, read, now);
      order = sub.order!;
    }
    if (sendOrders && order.retryAtMs !== null && order.retryAtMs <= now && !attempt) {
      const verified = list?.items.some(item => item.id === order.recurringItemId && item.description === order.terms!.reference);
      if (order.state === 'wanted' && sub.pastOrders?.length && !resuming) methodCustomerId = refreshMethod(change, sub, read, now);
      if (order.state === 'unresolved' && !verified) order.retryAtMs = order.nextReadAtMs;
      else if (order.retryAtMs !== null && order.retryAtMs <= now) attempt = begin(change, sub, now, policy);
    }
    due(s, order.retryAtMs);
    due(s, order.nextReadAtMs);
    publish(change, sub, now, policy);
    if (blocksBillingClearance(s, sub, now)) quiet = false;
    if (pastMayBill(s, sub, now)) due(s, now + DAY);
    if (order.quietAfterMs !== null && now <= order.quietAfterMs) {
      quiet = false;
      if (s.erasedAtMs !== null) due(s, order.quietAfterMs + 1);
    }
  }
  if (hasUnexpectedOrders(s) || s.owed.some((o) => !o.resolution)) due(s, now + DAY);
  if (s.erasedAtMs !== null && !read.quietEmitted) {
    if (quiet) change.writes.push(newEffect(providerQuietId(s.id), { kind: 'provider_quiet', subjectId: s.id }, now));
    else due(s, now + DAY);
  }
  return { ...change, attempt, relistFromMs, methodCustomerId };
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
  const sub = s.subscriptions.find((sub) => sub.order?.attemptKeys.includes(attempt.id));
  const answered = recordAnswer(attempt, answer, now);
  change.writes.push(answered);
  if (!sub) {
    const past = s.subscriptions.flatMap(x => x.pastOrders ?? []).find(o => o.attemptKeys.includes(attempt.id));
    if (past && attempt.operation === 'create_order') {
      const id = answered.providerIds.recurringItemId;
      if (id && id !== past.recurringItemId && !past.endedIds?.includes(id)) {
        past.observedIds = [...new Set([...(past.observedIds ?? []), id])];
        alertItem(change, 'order_unexpected', id, now);
        due(s, now);
      }
    }
    return change;
  }
  const order = sub.order!;
  const create = attempt.operation === 'create_order';
  if (!create && !activeBinding(order)) return change;
  const observed = observedIds(before, order);
  if (create && (observed.length || order.recurringItemId || order.state === 'ended')) {
    if (!answer.ok) return change;
    const id = answer.value.recurringItemId;
    const bound = order.recurringItemId;
    if (bound === id || order.resolution?.ids.includes(id)) return change;
    const pending = new Set(observed);
    if (bound && order.state === 'exists') pending.add(bound);
    if (!order.endedIds?.includes(id)) pending.add(id);
    if (!pending.size) return change;
    // Withdraw the inferred binding. Only a matching read of the answered id can restore it.
    order.recurringItemId = null;
    order.retryAtMs = null;
    order.state = 'unresolved';
    order.observedIds = [...pending];
    order.nextReadAtMs = now;
    for (const key of pending) alertItem(change, 'order_unresolved', key, now, sub);
  } else if (answer.ok || answered.state === 'unknown') {
    if (create) {
      order.state = answer.ok ? 'exists' : 'unresolved';
      if (answer.ok) order.recurringItemId = answer.value.recurringItemId;
      else alert(change, 'order_unresolved', attempt.id, now, sub);
      if (answer.ok) {
        // An answer may outlive its subscription: an order nobody waits for is cancelled, never left to bill.
        if (sub.status === 'ended' && !sub.stop) stop(sub, { by: 'system', reason: STOP_REASONS.late_order, atMs: sub.paidEndMs! });
        if (sub.stop) order.retryAtMs = now;
      }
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
  else if (!order || !activeBinding(order) || !sub.stop) return null;
  order.retryAtMs = now;
  due(change.subscriber, now);
  return change;
}
