/**
 * The outbox: creating, leasing and finishing effects. Pure; the caller commits what they return.
 */
import type { Alert, ClosedReason, Effect, EffectTask, Order, ProviderAccount, ProviderPayment } from './records.js';
import type { PaymentsStorage } from './storage.js';
import type { GrantResult, Subscription } from './subscriptions.js';

/**
 * What an app supplies: what its orders mean. Each handler may run more than once for one `key`,
 * also at the same time, so it must be idempotent on `key` in its own store. A handler that throws
 * is run again later.
 */
export interface EffectHandlers {
  /**
   * Serialize fulfil and reversed by paymentKey in the app's transaction. Deliver at most
   * once per paymentKey across all attempts. Read the saved answer for (paymentKey, attempt)
   * before checking business state. Save a refusal with its attempt in the same transaction
   * as the decision. Commit delivery and its answer together. Reject older attempts and
   * honour recovery already recorded. A paused worker can outlive a refund.
   *
   * Lease retries keep the attempt. Only an operator can authorize a higher attempt.
   * A late payment of a latePayment: 'grant' order may fulfil an order after close.
   */
  fulfil(paid: {
    key: string;
    paymentKey: string;
    attempt: number;
    checkoutId: string;
    order: Order;
    account: ProviderAccount;
    payment: ProviderPayment;
  }): Promise<void | { status: 'blocked'; reason?: string }>;
  /**
   * Release only a waiting order. If completion was lost, close and reversed can both arrive
   * in either order. Never move an order that was delivered, even after recovery.
   */
  close?(closed: { key: string; checkoutId: string; order: Order; reason: ClosedReason }): Promise<void>;
  /** Tell a person. Resolve only once the alert is known to be delivered. */
  alert(alert: Alert & { key: string }): Promise<void>;
}

/** An effect started this often without finishing raises an alert. */
export const EFFECT_ALERT_TRIES = 5;
const MINUTE_MS = 60_000;
const MAX_BACKOFF_MS = 60 * MINUTE_MS;

/** The id of a period's delivery. The owner's release of a blocked one is another delivery. */
export const periodPaidId = (paymentKey: string, delivery = 1) => (delivery === 1 ? `period_paid:${paymentKey}` : `period_paid:${paymentKey}:r${delivery}`);

export function newEffect(id: string, task: EffectTask, nowMs: number): Effect {
  return { type: 'effect', id, version: 1, task, dueAtMs: nowMs, tries: 0, lastError: null, createdAtMs: nowMs, doneAtMs: null };
}

export function orderIds(order: Order) {
  return { subjectId: order.subjectId, orderId: order.id, orderKind: order.kind };
}

export function subscriptionIds(sub: Subscription) {
  // A checkout id is the order id followed by its numeric sequence.
  const id = sub.firstCheckoutId;
  return { orderId: id.slice(0, id.lastIndexOf('.')), orderKind: 'subscription_first' };
}

// A reversal reminder has only a payment key. Look up the immutable order identity.
export async function identifyAlert(db: PaymentsStorage, alert: Alert): Promise<Alert> {
  if (!alert.paymentKey || alert.orderId || alert.reason === 'renewal_unattributed') return alert;
  const fact = await db.get('payment', alert.paymentKey);
  if (!fact) return alert;
  const link = fact.subscription;
  const checkout = fact.checkoutId ? await db.get('checkout', fact.checkoutId) : null;
  const sub = !checkout && link ? (await db.get('subscriber', link.subjectId))?.subscriptions[link.sequence - 1] : null;
  const ids = checkout ? orderIds(checkout.order) : sub && link ? { ...subscriptionIds(sub), subjectId: link.subjectId } : {};
  return { ...alert, ...ids, paymentId: fact.payment.paymentId, checkoutId: fact.checkoutId };
}

export function alertEffect(key: string, alert: Alert, nowMs: number): Effect {
  return newEffect(`alert:${key}`, { kind: 'alert', alert }, nowMs);
}

/**
 * Take an effect for `leaseMs`, which must outlast the handler. Null when it is done or not due.
 * Commit the writes before running the handler. A worker that dies is replaced once its lease ends.
 * Starting it for the fifth time also alerts: counted here, so a handler that kills its
 * process is noticed too.
 */
export function claimEffect(effect: Effect, nowMs: number, leaseMs: number): { effect: Effect; writes: Effect[] } | null {
  if (effect.dueAtMs === null || effect.dueAtMs > nowMs) return null;
  const { task } = effect;
  const claimed: Effect = { ...effect, version: effect.version + 1, tries: effect.tries + 1, dueAtMs: nowMs + leaseMs };
  const writes = [claimed];
  if (claimed.tries === EFFECT_ALERT_TRIES && task.kind !== 'alert') {
    const paymentId = task.kind === 'fulfil' ? task.payment.paymentId : null;
    const detail = `${effect.id} was started ${claimed.tries} times`;
    const ids =
      'order' in task && task.order
        ? orderIds(task.order)
        : 'subjectId' in task
          ? { subjectId: task.subjectId }
          : task.kind === 'reversed' && task.subscription
            ? { subjectId: task.subscription.subjectId }
            : {};
    const payment = 'paymentKey' in task ? { paymentKey: task.paymentKey } : {};
    writes.push(
      alertEffect(
        effect.id,
        { ...ids, ...payment, reason: 'effect_failing', checkoutId: 'checkoutId' in task ? task.checkoutId : null, paymentId, detail },
        nowMs
      )
    );
  }
  return { effect: claimed, writes };
}

/** The handler succeeded. A conflict on this commit means another worker took the effect over: fine. */
export function completeEffect(claimed: Effect, nowMs: number, result: GrantResult | null = null): Effect {
  return { ...claimed, version: claimed.version + 1, dueAtMs: null, lastError: null, doneAtMs: nowMs, result };
}

/** The handler threw: run it again later, for as long as it takes. */
export function failEffect(claimed: Effect, error: string, nowMs: number): Effect {
  const backoff = Math.min(MINUTE_MS * 2 ** Math.min(claimed.tries - 1, 10), MAX_BACKOFF_MS);
  return { ...claimed, version: claimed.version + 1, dueAtMs: nowMs + backoff, lastError: error.slice(0, 1000) };
}
