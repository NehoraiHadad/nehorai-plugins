import type { ProviderAttempt } from './records.js';
import type { Agreement, StandingOrder, Subscriber, Subscription, SubscriptionPolicy } from './subscriptions.js';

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

/** A recorded request leaves within this time or not at all. */
export const SEND_WITHIN_MS = 60_000;
/** So it is over, answered or not, this long after it was recorded. */
export const requestOverMs = (policy: SubscriptionPolicy) => SEND_WITHIN_MS + policy.requestTimeoutMs + policy.maxRunMs;

/**
 * Whether a cancellation we sent may have reached the provider. Only two things rule it out: the
 * answer that it was never accepted, or the order read active once the request was surely over.
 * An attempt that a read marked `failed` proves nothing by itself: it may still be on its way.
 */
export const cancelMayHaveArrived = (order: StandingOrder, attempts: ProviderAttempt[], policy: SubscriptionPolicy) =>
  attempts.some((a) => {
    if (a.operation !== 'cancel_order' || !order.attemptKeys.includes(a.id)) return false;
    if (a.state === 'failed' && a.error && a.error.kind !== 'unknown_outcome') return false;
    return order.missing || order.statusReadAtMs === null || order.statusReadAtMs <= a.sentAtMs + requestOverMs(policy);
  });
