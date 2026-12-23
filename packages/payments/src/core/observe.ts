import { recurringMayBill } from '../types/provider-result.js';
import { alert, stop, STOP_REASONS, type Change } from './lifecycle.js';
import type { OrderRead } from './orders.js';
import { DAY, instant, israelDate } from './periods.js';
import type { ProviderAttempt } from './records.js';
import type { RecurringItem, StandingOrder, Subscription } from './subscriptions.js';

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
    if (a.operation === 'cancel_order' && a.terms.recurringItemId !== order.recurringItemId) continue;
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

export function alertItem(change: Change, reason: 'order_missing' | 'order_unexpected' | 'order_unresolved', id: string, now: number, sub?: Subscription) {
  const key = `${reason}:${id}`;
  const alerts = change.subscriber.orderAlerts;
  if (alerts.includes(key)) return;
  alerts.push(key);
  alert(change, reason, id, now, sub);
}

export function observe(change: Change, sub: Subscription, read: OrderRead, attempts: ProviderAttempt[], now: number) {
  const order = sub.order!;
  const { reference } = order.terms!;
  if (order.statusReadAtMs !== null && read.readAtMs < order.statusReadAtMs) return;
  const matches = read.items.filter((i) => i.description === reference);
  const outstanding = new Set(order.observedIds);
  const create = [...attempts].reverse().find(a => a.operation === 'create_order' && order.attemptKeys.includes(a.id));
  const confirmed = create?.state === 'succeeded' ? create.providerIds.recurringItemId : null;
  const bound = order.recurringItemId ?? (confirmed && matches.some(i => i.id === confirmed) ? confirmed : null);
  const listed = read.items.find(i => i.id === bound);
  order.missing = !!(bound && !listed && create && read.readAtMs > create.sentAtMs + DAY);
  if (order.missing) {
    order.statusReadAtMs = read.readAtMs;
    alertItem(change, 'order_missing', bound!, now, sub);
  }
  const ended = new Set(order.endedIds);
  const changed = read.items.some(i => i.id === bound && i.description !== reference);
  const replacement = bound && matches.some(item => item.id !== bound);
  if (outstanding.size || matches.length > 1 || changed || replacement) {
    if (bound && order.state === 'exists') outstanding.add(bound);
    for (const item of matches) outstanding.add(item.id);
    for (const id of outstanding) {
      const rows = read.items.filter(item => item.id === id);
      if (!rows.length) continue;
      alertItem(change, 'order_unresolved', id, now, sub);
      if (rows.every(item => !recurringMayBill(item.status))) {
        outstanding.delete(id);
        ended.add(id);
      } else ended.delete(id);
    }
    order.endedIds = [...ended];
    order.observedIds = [...outstanding];
    order.statusReadAtMs = read.readAtMs;
    if (changed) order.recurringItemId = null;
    if (!listed || changed) {
      if (!order.recurringItemId) order.retryAtMs = null;
      order.state = outstanding.size ? 'unresolved' : 'ended';
      if (!outstanding.size) {
        order.nextReadAtMs = null;
        if (!sub.stop) stop(sub, { by: 'system', reason: 'orders ended', atMs: now });
      }
      return;
    }
  }
  const item = bound ? listed : matches[0];
  if (!item) return;
  const binding = order.recurringItemId === null;
  order.recurringItemId = item.id;
  order.status = item.status;
  order.providerStatus = item.providerStatus;
  order.statusReadAtMs = read.readAtMs;
  if (mismatch(order, item) && !order.termsMismatch) {
    order.termsMismatch = true;
    alert(change, 'terms_mismatch', reference, now, sub);
  }
  order.state = recurringMayBill(item.status) ? 'exists' : 'ended';
  // Only a newly discovered order backdates the stop to the paid boundary.
  const known = confirmed === item.id;
  const foundLate = binding && !known && now >= sub.paidEndMs!;
  const stoppedAtMs = foundLate ? sub.paidEndMs! : now;
  if (foundLate && sub.stop) sub.stop.atMs = Math.min(sub.stop.atMs, stoppedAtMs);
  resolveAttempts(change, order, attempts, now);
  if (order.state === 'ended') {
    order.retryAtMs = null;
    order.nextReadAtMs = null;
    if (!sub.stop) stop(sub, { by: item.canceledBy === 'customer' ? 'customer_at_provider' : 'system', reason: 'order ended', atMs: stoppedAtMs });
  } else if (foundLate || (binding && (sub.stop || sub.status === 'ended'))) {
    if (sub.stop) order.retryAtMs ??= stoppedAtMs;
    else stop(sub, { by: 'system', reason: STOP_REASONS.late_order, atMs: stoppedAtMs });
  }
  if (outstanding.size) order.state = 'unresolved';
}
