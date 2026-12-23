import type { Checkout, Hold, PaymentFact } from './records.js';
import type { PaymentsStorage } from './storage.js';
import { reversedMinor } from './reversals.js';

export type HoldRefusal = 'wrong_amount' | 'wrong_currency' | 'unavailable';
export type HoldResult = { ok: true } | { ok: false; reason: HoldRefusal };

export function priceMismatch(payment: Pick<PaymentFact['payment'], 'amountMinor' | 'currency'>, expected: { amountMinor: number; currency: string }) {
  if (payment.currency !== expected.currency) return 'wrong_currency';
  if (payment.amountMinor !== expected.amountMinor) return 'wrong_amount';
  return null;
}

/** Decided to be granted: by the core, or by a person who released it. */
export const accepted = ({ disposition: d }: PaymentFact) => d.status === 'fulfilled' || (d.status === 'held' && d.hold.resolution?.action === 'fulfilled');

export function available(fact: PaymentFact) {
  return !fact.reservedMinor && !fact.disputedMinor && !reversedMinor(fact);
}

export async function checkoutRefusal(db: PaymentsStorage, checkout: Checkout, fact: PaymentFact, hold: Hold): Promise<HoldRefusal | null> {
  const mismatch = priceMismatch(fact.payment, checkout.order);
  if (mismatch) return mismatch;
  if (!available(fact) || checkout.order.kind === 'subscription_first' || checkout.closedReason === 'superseded') return 'unavailable';
  const retry = hold.reason === 'blocked' && checkout.winningPaymentId === fact.payment.paymentId;
  if (checkout.state === 'paid' && !retry) return 'unavailable';
  if (checkout.closedReason === 'held' && (await db.get('effect', 'close:' + checkout.id))) return 'unavailable';
  return null;
}
