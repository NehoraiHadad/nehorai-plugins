import { available, checkoutRefusal } from './holds.js';
import { overrides, renewalRefusal } from './renewal.js';
import { normalizePayment, refundableBalance } from './reversals.js';
import type { PaymentFact } from './records.js';
import type { PaymentsStorage } from './storage.js';
import type { Subscriber, SubscriptionStorage } from './subscriptions.js';

type Action = 'fulfilled' | 'dismissed' | 'requestRefund' | 'recordExternalRefund' | 'resolveOwed';

export function attention(db: PaymentsStorage, subscriptions?: SubscriptionStorage) {
  // Only project the payment fields an operator needs. Provider evidence stays in storage.
  async function context(stored: PaymentFact, owner?: Subscriber) {
    const link = stored.subscription;
    const subscriber = owner ?? (link && (await db.get('subscriber', link.subjectId)));
    const sub = link && subscriber?.subscriptions[link.sequence - 1];
    const checkoutId = stored.checkoutId ?? sub?.firstCheckoutId;
    const checkout = checkoutId ? await db.get('checkout', checkoutId) : null;
    const seen = checkout?.payments.find((p) => p.payment.paymentId === stored.payment.paymentId);
    const fact = normalizePayment(stored, seen?.everSucceeded);
    const { paymentId, amountMinor, currency } = fact.payment;
    const row = {
      paymentKey: fact.id,
      paymentId,
      amountMinor,
      currency,
      checkoutId: fact.checkoutId,
      order: checkout?.order ?? null,
      subjectId: link?.subjectId ?? checkout?.order.subjectId ?? null,
      subscription: link ?? null,
      refundableMinor: refundableBalance(fact),
    };
    return { fact, row, checkout, subscriber, sub };
  }

  function refunds(fact: PaymentFact): Action[] {
    const actions: Action[] = [];
    if (fact.subscription && !subscriptions) return actions;
    if (refundableBalance(fact) > 0) actions.push('requestRefund');
    if (!fact.reservedMinor && fact.refundedMinor < fact.payment.amountMinor && (fact.succeeded || fact.evidence?.lookup.shown === 'contradictory'))
      actions.push('recordExternalRefund');
    return actions;
  }

  async function openHolds(limit: number) {
    const rows = [];
    for (const stored of await db.openHolds(limit)) {
      if (stored.disposition.status !== 'held') continue;
      const { hold } = stored.disposition;
      const { fact, row, checkout, subscriber, sub } = await context(stored);
      const actions = refunds(fact);
      if (available(fact)) actions.push('dismissed');
      const period = sub?.periods.length;
      const allowed =
        subscriptions && subscriber && period !== undefined && !fact.checkoutId
          ? overrides.filter((o) => !renewalRefusal(subscriber, fact, period, o))
          : [];
      if (allowed.length || (fact.checkoutId && checkout && !(await checkoutRefusal(db, checkout, fact, hold)))) actions.push('fulfilled');
      const renewal = allowed.length ? { period: period!, overrides: allowed } : null;
      rows.push({ ...row, reason: hold.reason, detail: hold.detail ?? null, heldAtMs: hold.heldAtMs, actions, renewal });
    }
    return rows;
  }

  async function openOwed(limit: number) {
    if (!subscriptions) throw Error('Subscriptions disabled');
    const subscribers = await subscriptions.subscribersWithOpenOwed(limit);
    const entries = subscribers.flatMap((owner) => owner.owed.filter((e) => !e.resolution).map((entry) => ({ owner, entry })));
    const rows = [];
    for (const { owner, entry } of entries.sort((a, b) => a.entry.openedAtMs - b.entry.openedAtMs).slice(0, limit)) {
      const stored = await db.get('payment', entry.paymentKey);
      if (!stored) throw Error('Missing payment for open obligation');
      const { fact, row } = await context(stored, owner);
      const actions: Action[] = entry.kind === 'refund' ? refunds(fact) : ['resolveOwed'];
      rows.push({ ...row, kind: entry.kind, reason: entry.reason, openedAtMs: entry.openedAtMs, actions });
    }
    return rows;
  }

  return { openHolds, openOwed };
}
