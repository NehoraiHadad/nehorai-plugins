import { grantableSale } from './agreements.js';
import { available, checkoutRefusal } from './holds.js';
import { type Override, overrides, renewalRefusal } from './renewal.js';
import { normalizePayment, refundableBalance } from './reversals.js';
import type { HoldReason, Order, PaymentFact, ProviderAccount } from './records.js';
import type { PaymentsStorage } from './storage.js';
import type { Owed, Subscriber, SubscriptionStorage } from './subscriptions.js';

type Action = 'fulfilled' | 'dismissed' | 'requestRefund' | 'recordExternalRefund' | 'resolveOwed';

export type AttentionPage<Row> = { rows: Row[]; more: boolean };

type PaymentDetails = {
  account: ProviderAccount;
  paymentId: string;
  amountMinor: number;
  currency: string;
  refundableMinor: number;
  order: Order | null;
  checkoutId: string | null;
  subscription: NonNullable<PaymentFact['subscription']> | null;
};

export type HoldRow = PaymentDetails & {
  paymentKey: string;
  subjectId: string | null;
  proven: boolean;
  reason: HoldReason;
  detail: string | null;
  heldAtMs: number;
  actions: Action[];
  renewal: { period: number; overrides: Override[] } | null;
};

export type OwedRow = Omit<Owed, 'resolution'> & {
  subjectId: string;
  actions: Action[];
} & (PaymentDetails | { [K in keyof PaymentDetails]: null });

function lookahead(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid limit');
  return limit + 1;
}

export function attention(db: PaymentsStorage, subscriptions?: SubscriptionStorage, manual = (_: PaymentFact['account']) => false) {
  // Only project the payment fields an operator needs. Provider evidence stays in storage.
  async function context(stored: PaymentFact, owner?: Subscriber) {
    const link = stored.subscription;
    const subscriber = owner ?? (link && (await db.get('subscriber', link.subjectId)));
    const sub = link && subscriber?.subscriptions[link.sequence - 1];
    const checkoutId = stored.checkoutId ?? sub?.firstCheckoutId;
    const checkout = checkoutId ? await db.get('checkout', checkoutId) : null;
    const seen = stored.checkoutId ? checkout?.payments.find((p) => p.payment.paymentId === stored.payment.paymentId) : undefined;
    const fact = normalizePayment(stored, seen?.everSucceeded);
    const { paymentId, amountMinor, currency } = fact.payment;
    const row = {
      paymentKey: fact.id,
      account: fact.account,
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
    if (!manual(fact.account) && refundableBalance(fact) > 0) actions.push('requestRefund');
    if (
      !fact.reservedMinor &&
      fact.refundedMinor < fact.payment.amountMinor &&
      (fact.succeeded || fact.evidence?.lookup.shown === 'contradictory')
    )
      actions.push('recordExternalRefund');
    return actions;
  }

  async function openHolds(limit: number): Promise<AttentionPage<HoldRow>> {
    const rows: HoldRow[] = [];
    const held = await db.openHolds(lookahead(limit));
    for (const stored of held.slice(0, limit)) {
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
      if (allowed.length || grantableSale(subscriber, fact) || (fact.checkoutId && checkout && !(await checkoutRefusal(db, checkout, fact, hold)))) actions.push('fulfilled');
      const renewal = allowed.length ? { period: period!, overrides: allowed } : null;
      rows.push({
        ...row,
        proven: fact.succeeded,
        reason: hold.reason,
        detail: hold.detail ?? null,
        heldAtMs: hold.heldAtMs,
        actions,
        renewal,
      });
    }
    return { rows, more: held.length > limit };
  }

  async function openOwed(limit: number): Promise<AttentionPage<OwedRow>> {
    if (!subscriptions) throw Error('Subscriptions disabled');
    const subscribers = await subscriptions.subscribersWithOpenOwed(lookahead(limit));
    const entries = subscribers.flatMap((owner) => owner.owed.filter((e) => !e.resolution).map((entry) => ({ owner, entry })));
    const rows: OwedRow[] = [];
    for (const { owner, entry } of entries.sort((a, b) => a.entry.openedAtMs - b.entry.openedAtMs).slice(0, limit)) {
      const stored = await db.get('payment', entry.paymentKey);
      const { paymentKey, kind, reason, openedAtMs } = entry;
      const obligation = { paymentKey, kind, reason, openedAtMs, subjectId: owner.id };
      if (!stored) {
        rows.push({
          ...obligation,
          actions: [],
          account: null,
          paymentId: null,
          amountMinor: null,
          currency: null,
          refundableMinor: null,
          order: null,
          checkoutId: null,
          subscription: null,
        });
        continue;
      }
      const { fact, row } = await context(stored, owner);
      const actions: Action[] = entry.kind === 'refund' ? refunds(fact) : ['resolveOwed'];
      rows.push({ ...row, ...obligation, actions });
    }
    return { rows, more: entries.length > limit };
  }

  return { openHolds, openOwed };
}
