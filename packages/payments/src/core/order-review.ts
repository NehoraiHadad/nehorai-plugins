import type { StandingOrder, Subscriber } from './subscriptions.js';

export function observedIds(subscriber: Subscriber, order: StandingOrder): string[] {
  if (order.observedIds) return order.observedIds;
  if (order.state !== 'unresolved') return [];
  // Legacy alerts identify items only at subscriber scope.
  const prefix = 'order_unresolved:';
  return subscriber.orderAlerts.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}

export function blocksBillingClearance(subscriber: Subscriber, order: StandingOrder, now: number) {
  if (order.state === 'exists' || order.state === 'creating' || order.state === 'wanted') return true;
  return order.state === 'unresolved' && (observedIds(subscriber, order).length > 0 ||
    (order.quietAfterMs !== null && now <= order.quietAfterMs));
}

/** A confirmed binding may coexist with other items still under review. */
export function activeBinding(order: StandingOrder) {
  if (order.state === 'exists') return true;
  const id = order.recurringItemId;
  return order.state === 'unresolved' && id !== null && order.observedIds?.includes(id) === true;
}
