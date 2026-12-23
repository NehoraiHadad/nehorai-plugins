import { saleOf, saleReversed } from './agreements.js';
import { closeUndelivered } from './delivery.js';
import { newEffect, periodPaidId } from './effects.js';
import { due, edit, publish, stop, STOP_REASONS } from './lifecycle.js';
import type { PaymentFact, PaymentsRecord } from './records.js';
import type { PaymentsStorage } from './storage.js';
import type { SubscriptionPolicy } from './subscriptions.js';
import { fullyReversed, reversedMinor, type Reversal } from './reversals.js';

export async function mayHaveDelivered(db: PaymentsStorage, fact: PaymentFact) {
  const { disposition, subscription } = fact;
  if (disposition.status !== 'fulfilled' && !(disposition.status === 'held' && disposition.hold.resolution?.action === 'fulfilled')) return false;
  if (!subscription) return true;
  const subscriber = await db.get('subscriber', subscription.subjectId);
  // A held sale can be delivered again under another effect, so the sale itself tells.
  const agreementSale = saleOf(subscriber, fact);
  if (agreementSale) return agreementSale.sale.delivered || agreementSale.sale.decision === 'granted';
  const effect = await db.get('effect', periodPaidId(fact.id));
  if (effect) return effect.result !== 'blocked' && effect.result !== 'superseded';
  return !subscriber?.owed.some((entry) => entry.paymentKey === fact.id && entry.kind === 'refund');
}

/** The caller commits the proof, fact, subscriber and outbox together. */
export async function applyReversal(
  db: PaymentsStorage,
  fact: PaymentFact,
  r: Reversal,
  writes: PaymentsRecord[],
  now: number,
  policy?: SubscriptionPolicy
) {
  const { disposition, subscription: link } = fact;
  if (await mayHaveDelivered(db, fact)) {
    const checkout = fact.checkoutId ? await db.get('checkout', fact.checkoutId) : null;
    if (!checkout && !link) throw Error('Missing original order');
    writes.push(
      newEffect(
        'reversed:' + r.id,
        {
          kind: 'reversed',
          reversalId: r.id,
          reason: r.kind,
          paymentKey: fact.id,
          currency: r.currency,
          originalMinor: fact.payment.amountMinor,
          amountMinor: r.proof!.amountMinor,
          cumulativeMinor: reversedMinor(fact),
          reversalVersion: fact.reversalVersion,
          order: checkout?.order ?? null,
          subscription: link ?? null,
        },
        now
      )
    );
  }
  if (!fullyReversed(fact)) return;
  const resolution = { by: r.proof!.by, note: r.id, atMs: now };
  if (disposition.status === 'held' && !disposition.hold.resolution) {
    disposition.hold.resolution = { ...resolution, action: r.kind === 'refund' ? 'refunded' : 'charged_back' };
    await closeUndelivered(db, fact, writes, now);
  }
  // Activation also writes the fact. If it loses this race it sees the reversal before granting.
  if (!link) return;
  const before = await db.get('subscriber', link.subjectId);
  if (!before || !policy) throw Error('Subscription refunds require the subscription runtime');
  const change = edit(before);
  const s = change.subscriber;
  for (const entry of s.owed) {
    if (entry.paymentKey === fact.id && entry.kind === 'refund' && !entry.resolution) entry.resolution = resolution;
  }
  const sub = s.subscriptions[link.sequence - 1];
  saleReversed(sub, fact.payment.paymentId, now);
  const period = sub.periods.find((p) => p.paymentKey === fact.id);
  if (period && period.reversedAtMs === undefined) {
    if (period === sub.periods.at(-1) && sub.resume) sub.resume = null;
    period.reversedAtMs = r.proof!.effectiveAtMs;
    if (sub.status === 'live' && period === sub.periods.at(-1) && period.reversedAtMs < sub.paidEndMs!) {
      stop(sub, { by: 'system', reason: STOP_REASONS.reversed, atMs: now });
      publish(change, sub, now, policy);
    }
  }
  due(s, now);
  writes.push(...change.writes);
}
