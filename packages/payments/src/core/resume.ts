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
  for (const { customerId, items } of read.orders) {
    const subs = change.subscriber.subscriptions.filter(sub => sub.customerId === customerId);
    for (const item of items) {
      const current = subs.find(sub => sub.order?.terms?.reference === item.description);
      if (current) {
        const order = current.order!;
        // A newer live observation invalidates earlier terminal evidence.
        if (current.resume && ['ended', 'never'].includes(order.state) && recurringMayBill(item.status)) {
          order.state = 'unresolved';
          order.observedIds = [item.id];
          order.nextReadAtMs = now;
          alertItem(change, 'order_unexpected', item.id, now, current);
        }
        continue;
      }
      const past = subs
        .flatMap(sub => sub.pastOrders ?? [])
        .find(o => o.terms?.reference === item.description || o.recurringItemId === item.id || o.observedIds?.includes(item.id));
      if (past) {
        const ids = new Set(past.observedIds);
        if (items.some(i => i.id === item.id && recurringMayBill(i.status))) ids.add(item.id);
        else ids.delete(item.id);
        past.observedIds = [...ids];
        if (!ids.has(item.id)) continue;
      }
      alertItem(change, 'order_unexpected', item.id, now);
    }
  }
}

function ready(s: Subscriber, sub: Subscription, read: SubscriberRead, now: number) {
  const order = sub.order!;
  return (
    s.erasedAtMs === null &&
    sub.status === 'live' &&
    now < sub.paidEndMs! &&
    !pastMayBill(s, sub, now) &&
    (order.state === 'never' || (order.state === 'ended' && order.statusReadAtMs !== null)) &&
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
