import { agreementProblem } from './agreements.js';
import { observedIds } from './order-review.js';
import { retryOrder } from './orders.js';
import type { Alert, ProviderAttempt } from './records.js';
import type { GrantReader } from './storage.js';
import type { StandingOrder, Subscriber, Subscription } from './subscriptions.js';

/** What a person must look at in one subscriber, beyond its held payments and owed entries. */
export interface SubscriberProblems {
  /** Orders to verify at the provider: exactly the ids `resolveOrder` takes. */
  ordersToResolve: Array<{ sequence: number; itemIds: string[]; reason: 'unresolved' | 'missing' }>;
  /** Orders of this customer at the provider that none of ours explains. */
  unexpectedOrderIds: string[];
  /** The last create or cancel failed and the worker will not send it again by itself. `retryOrder` takes the attempt when `retryable`. */
  failedOrders: Array<{ sequence: number; operation: 'create' | 'cancel'; attempt: ProviderAttempt | null; retryable: boolean }>;
  agreements: Array<{ sequence: number; agreementId: string | null; reason: 'still_billable' | 'unreadable' }>;
  /** Nothing to do now, but keep listing it: an order id alerts only once, even when it disappears and returns. */
  watch: boolean;
}

const SUBSCRIBER_ALERTS: ReadonlySet<Alert['reason']> = new Set(['order_failed', 'order_missing', 'order_unresolved', 'order_unexpected', 'listing_incomplete']);

/** Whether an alert's subscriber belongs in the operator's queue. No listing finds it otherwise. */
export const isSubscriberProblem = (alert: Alert) => !!alert.subjectId && SUBSCRIBER_ALERTS.has(alert.reason);

const UNEXPECTED = 'order_unexpected:';

/** Item ids that an order of ours, or a person's decision, already accounts for. */
function explained({ subscriptions }: Subscriber) {
  const ids = new Set<string>();
  for (const { order, pastOrders = [] } of subscriptions) {
    for (const past of pastOrders) if (past.recurringItemId) ids.add(past.recurringItemId);
    for (const o of order ? [...pastOrders, order] : pastOrders) for (const id of [...(o.endedIds ?? []), ...(o.resolution?.ids ?? [])]) ids.add(id);
  }
  return ids;
}

async function failedOrder(reader: GrantReader, s: Subscriber, sub: Subscription, order: StandingOrder, now: number) {
  const create = order.state === 'not_created' || (order.state === 'never' && (!sub.customerId || !sub.paymentMethodId));
  if (create ? sub.status !== 'live' || sub.stop : !sub.stop) return null;
  // During a resume the old order may still need a cancel retry. Only its own keys count.
  const last = order.attemptKeys.at(-1);
  const attempt = last ? await reader.get('attempt', last) : null;
  const failed = attempt?.state === 'failed' ? attempt : null;
  const retryable = !!failed && retryOrder(s, failed, now) !== null;
  // The worker sends every other failed cancel again.
  if (!create && (failed?.operation !== 'cancel_order' || !retryable)) return null;
  return { sequence: sub.sequence, operation: create ? ('create' as const) : ('cancel' as const), attempt: failed, retryable };
}

export async function subscriberProblems(reader: GrantReader, s: Subscriber, now: number): Promise<SubscriberProblems> {
  const found: SubscriberProblems = { ordersToResolve: [], unexpectedOrderIds: [], failedOrders: [], agreements: [], watch: false };
  for (const sub of s.subscriptions) {
    const { sequence, order, agreement } = sub;
    const reason = agreement && agreementProblem(agreement);
    if (agreement && reason) found.agreements.push({ sequence, agreementId: agreement.id, reason });
    if (!order) continue;
    const observed = order.state === 'unresolved' ? observedIds(s, order) : [];
    if (observed.length) found.ordersToResolve.push({ sequence, itemIds: observed, reason: 'unresolved' });
    else if (order.state === 'exists' && order.missing && order.recurringItemId)
      found.ordersToResolve.push({ sequence, itemIds: [order.recurringItemId], reason: 'missing' });
    const failed = await failedOrder(reader, s, sub, order, now);
    if (failed) found.failedOrders.push(failed);
    if (s.orderAlerts.length && !['never', 'not_created', 'ended'].includes(order.state)) found.watch = true;
  }
  const known = explained(s);
  found.unexpectedOrderIds = s.orderAlerts.filter((key) => key.startsWith(UNEXPECTED)).map((key) => key.slice(UNEXPECTED.length)).filter((id) => !known.has(id));
  return found;
}
