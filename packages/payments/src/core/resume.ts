import { recurringMayBill } from '../types/provider-result.js';
import { alert, due, newOrder, type Change } from './lifecycle.js';
import { alertItem } from './observe.js';
import { observedIds, pastMayBill } from './order-review.js';
import type { SubscriberRead } from './orders.js';
import { israelDate } from './periods.js';
import type { Subscriber, Subscription } from './subscriptions.js';

export function pastItem(sub: Subscription, id: string) {
  return sub.pastOrders?.some(o => o.recurringItemId === id || o.endedIds?.includes(id) || o.observedIds?.includes(id));
}

export function reviewItems(change: Change, read: SubscriberRead, now: number) {
  const s = change.subscriber;
  for (const { customerId, items, readAtMs } of read.orders) {
    const subs = s.subscriptions.filter(sub => sub.customerId === customerId);
    const mayBill = new Set(items.filter(i => recurringMayBill(i.status)).map(i => i.id));
    const resolved = new Set<string>();
    for (const item of items) {
      const current = subs.find(sub => sub.order?.terms?.reference === item.description)?.order;
      if (current?.statusReadAtMs != null && readAtMs < current.statusReadAtMs) continue;
      const billable = mayBill.has(item.id);
      if (!billable) resolved.add(`order_unexpected:${item.id}`);
      if (current) continue;
      const past = subs
        .flatMap(sub => sub.pastOrders ?? [])
        .find(o => o.terms?.reference === item.description || o.recurringItemId === item.id || o.observedIds?.includes(item.id));
      if (past) {
        const ids = new Set(past.observedIds);
        if (billable) ids.add(item.id);
        else ids.delete(item.id);
        past.observedIds = [...ids];
      }
      // Only an item that may still bill is a question; a terminal one only closes its alert.
      if (billable) alertItem(change, 'order_unexpected', item.id, now);
    }
    if (resolved.size) s.orderAlerts = s.orderAlerts.filter(key => !resolved.has(key));
  }
}

/** An ended order may come back. Read it again in every pass that could replace it. */
export function mustConfirmEnd({ order, resume }: Subscription) {
  return !!resume && order?.state === 'ended';
}

/** Only a list read in this pass that shows the order unable to bill. Its absence proves nothing. */
function shownEnded(sub: Subscription, read: SubscriberRead) {
  const { recurringItemId, terms } = sub.order!;
  const items = read.orders.find(r => r.customerId === sub.customerId)?.items ?? [];
  const ours = items.filter(i => i.id === recurringItemId || i.description === terms!.reference);
  return ours.length > 0 && ours.every(i => !recurringMayBill(i.status)) && (recurringItemId === null || ours.some(i => i.id === recurringItemId));
}

function ready(s: Subscriber, sub: Subscription, read: SubscriberRead, now: number) {
  const order = sub.order!;
  return (
    s.erasedAtMs === null &&
    sub.status === 'live' &&
    now < sub.paidEndMs! &&
    !pastMayBill(s, sub, now) &&
    (order.state === 'never' || (order.state === 'ended' && shownEnded(sub, read))) &&
    !observedIds(s, order).length &&
    (order.quietAfterMs === null || now > order.quietAfterMs) &&
    !read.attempts.some(a => order.attemptKeys.includes(a.id) && a.operation === 'create_order' && (a.state === 'sent' || a.state === 'unknown'))
  );
}

export function planResume(change: Change, sub: Subscription, read: SubscriberRead, now: number) {
  const s = change.subscriber;
  const order = sub.order!;
  const end = sub.paidEndMs!;
  const retry = Math.min(now + 5 * 60_000, end);
  const method = read.activeMethod;
  const canReplace = ready(s, sub, read, now);
  if (sub.status !== 'live' || now >= end) {
    sub.resume = null;
    alert(change, 'order_failed', 'Resume failed: paid access expired or subscription ended', now, sub);
  } else if (!canReplace || !method || method.customerId !== sub.customerId) {
    due(s, retry);
    if (order.nextReadAtMs !== null) order.nextReadAtMs = Math.min(order.nextReadAtMs, retry);
    if (canReplace) return sub.customerId;
  } else if (method.id === null) {
    sub.resume = null;
    alert(change, 'order_failed', 'Cannot resume without an active payment method', now, sub);
  } else {
    const count = (sub.pastOrders ??= []).push(order);
    sub.stop = null;
    sub.resume = null;
    sub.order = newOrder(
      {
        ...order.terms!,
        reference: `${s.app}:sub:${s.id}.${sub.sequence}-r${count}`,
        dateStart: israelDate(end),
        paymentMethodId: method.id,
      },
      now
    );
  }
  return null;
}

// An operator or automatic retry may follow a card change since the refused create.
export function refreshMethod(change: Change, sub: Subscription, read: SubscriberRead, now: number) {
  const order = sub.order!;
  const method = read.activeMethod;
  if (now >= sub.paidEndMs!) return null; // begin rejects an expired start date.
  const blocked = pastMayBill(change.subscriber, sub, now);
  if (!method || method.customerId !== sub.customerId || blocked) {
    order.retryAtMs = Math.min(now + 5 * 60_000, sub.paidEndMs!);
    return blocked ? null : sub.customerId;
  }
  if (method.id === null) {
    order.state = 'not_created';
    order.retryAtMs = null;
    alert(change, 'order_failed', 'No active payment method for resume retry', now, sub);
  } else order.terms!.paymentMethodId = method.id;
  return null;
}
