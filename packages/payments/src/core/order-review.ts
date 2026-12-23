import type { ProviderAttempt } from './records.js';
import type { Agreement, StandingOrder, Subscriber, Subscription } from './subscriptions.js';

export function hasUnexpectedOrders(s: Subscriber) {
  return s.orderAlerts.some(key => key.startsWith('order_unexpected:'));
}

export function observedIds(subscriber: Subscriber, order: StandingOrder): string[] {
  if (order.observedIds) return order.observedIds;
  if (order.state !== 'unresolved') return [];
  // Legacy alerts identify items only at subscriber scope.
  const prefix = 'order_unresolved:';
  return subscriber.orderAlerts.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}

export function pastMayBill(s: Subscriber, sub: Subscription, now: number) {
  return sub.pastOrders?.some(o => !['ended', 'never'].includes(o.state) || observedIds(s, o).length > 0 ||
    (o.quietAfterMs !== null && now <= o.quietAfterMs)) ?? false;
}

/** A granted sale the app has not answered for yet. It will bring its subscription back, whatever its status says now. */
export const deliveryPending = ({ agreement }: Subscription) => agreement?.sales.some((sale) => sale.decision === 'granted' && !sale.delivered) ?? false;

export function blocksBillingClearance(subscriber: Subscriber, sub: Subscription, now: number) {
  if (pastMayBill(subscriber, sub, now)) return true;
  if (deliveryPending(sub)) return true;
  const order = sub.order;
  if (!order) return false;
  if (order.state === 'exists' || order.state === 'creating' || order.state === 'wanted') return true;
  return order.state === 'unresolved' && (observedIds(subscriber, order).length > 0 ||
    (order.quietAfterMs !== null && now <= order.quietAfterMs));
}

export const agreementEnded = ({ status }: Agreement) => status === 'cancelled' || status === 'expired' || status === 'missing';

/** The provider may charge under it, now or after a suspension. */
export const agreementMayBill = ({ id, status }: Agreement) => id !== null && (status === 'approved' || status === 'active' || status === 'suspended');

/** A confirmed binding may coexist with other items still under review. */
export function activeBinding(order: StandingOrder) {
  if (order.state === 'exists') return true;
  const id = order.recurringItemId;
  return order.state === 'unresolved' && id !== null && order.observedIds?.includes(id) === true;
}

export const cancelMayHaveArrived = (order: StandingOrder, attempts: ProviderAttempt[]) =>
  attempts.some((a) => a.operation === 'cancel_order' && a.state !== 'failed' && order.attemptKeys.includes(a.id));
