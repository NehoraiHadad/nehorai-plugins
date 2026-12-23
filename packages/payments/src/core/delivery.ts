import { lastDeliveryId } from './agreements.js';
import { closeEffect } from './decide.js';
import { orderIds, alertEffect } from './effects.js';
import { paymentKey, type Effect, type PaymentFact, type PaymentsRecord } from './records.js';
import { fullyReversed, normalizePayment } from './reversals.js';
import type { GrantReader, PaymentsStorage } from './storage.js';

/** A paid checkout keeps its winner. Only that payment can be retried or close it. */
export async function closeUndelivered(db: PaymentsStorage, fact: PaymentFact, writes: PaymentsRecord[], now: number) {
  if (!fact.checkoutId) return;
  const checkout = await db.get('checkout', fact.checkoutId);
  if (!checkout || checkout.order.kind === 'subscription_first') return;
  if (checkout.state === 'paid') {
    if (checkout.winningPaymentId !== fact.payment.paymentId) return;
  } else if (checkout.closedReason !== 'held') return;
  if (await db.get('effect', 'close:' + checkout.id)) return;

  // Two operators resolving different holds must agree on which one was last.
  writes.push({ ...checkout, version: checkout.version + 1, updatedAtMs: now });
  if (checkout.closedReason === 'held') {
    for (const seen of checkout.payments) {
      if (seen.decision !== 'held' || seen.payment.paymentId === fact.payment.paymentId) continue;
      const other = await db.get('payment', paymentKey(checkout.account, seen.payment.paymentId));
      if (other?.disposition.status === 'held' && !other.disposition.hold.resolution) return;
    }
  }
  writes.push(closeEffect({ ...checkout, closedReason: 'held' }, now));
}

export async function finishBlocked(db: PaymentsStorage, effect: Effect, detail: string, writes: PaymentsRecord[], now: number) {
  const { task } = effect;
  if (task.kind !== 'fulfil') return;
  const { paymentId } = task.payment;
  const fact = normalizePayment((await db.get('payment', paymentKey(task.account, paymentId)))!);
  const d = fact.disposition;
  if (d.status === 'held' && d.hold.resolution?.action !== 'fulfilled') return;
  if (fullyReversed(fact)) return closeUndelivered(db, fact, writes, now);
  writes.push(
    {
      ...fact,
      version: fact.version + 1,
      disposition: { status: 'held', hold: { reason: 'blocked', attempt: task.attempt ?? 1, detail, heldAtMs: now, resolution: null } },
    },
    alertEffect('blocked:' + effect.id, { ...orderIds(task.order), reason: 'payment_held', checkoutId: task.checkoutId, paymentId, detail }, now)
  );
}

/**
 * Whether a subscription payment reached the app. A held sale the owner released has a later delivery, and that one counts.
 * `not_delivered`: refused, superseded, or skipped because the money had gone back. `unknown`: no delivery was ever asked for.
 */
export async function periodDelivery(reader: GrantReader, key: string): Promise<'waiting' | 'delivered' | 'not_delivered' | 'unknown'> {
  const fact = await reader.get('payment', key);
  if (!fact?.subscription) return 'unknown';
  const effect = await reader.get('effect', lastDeliveryId(await reader.get('subscriber', fact.subscription.subjectId), fact));
  if (!effect) return 'unknown';
  if (effect.doneAtMs === null) return 'waiting';
  return effect.result === 'granted' ? 'delivered' : 'not_delivered';
}

/** A stale success cannot replace a saved refusal. Report the disagreement once per attempt. */
export async function reportLateDelivery(db: PaymentsStorage, effect: Effect, now: number) {
  const { task } = effect;
  if (task.kind !== 'fulfil' || (await db.get('effect', effect.id))?.result !== 'blocked') return;
  const alert = alertEffect(
    'delivery-conflict:' + effect.id,
    {
      ...orderIds(task.order),
      reason: 'delivery_conflict',
      checkoutId: task.checkoutId,
      paymentId: task.payment.paymentId,
      detail: 'Delivery reported after refusal of attempt ' + (task.attempt ?? 1),
    },
    now
  );
  await db.commit([alert]);
}
