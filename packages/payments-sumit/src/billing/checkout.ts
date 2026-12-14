/**
 * What a checkout's payments prove. Pure functions, no I/O.
 *
 * SUMIT's hosted billing page puts our checkout reference on every payment made on it
 * (`Payment.ExternalIdentifier`, swagger 2026-12-14: "Caller-supplied identifier associated with
 * the payment, when available"; seen on the test organization on a declined attempt, 2026-12-14).
 * References are operation keys no other checkout uses, so:
 * - a payment carrying our reference is an attempt on our page (valid or declined);
 * - a payment carrying another reference is another checkout's;
 * - a valid payment carrying none, and belonging to no standing order, may be ours (that SUMIT
 *   always marks a successful page payment is not verified yet), so it keeps the outcome open.
 *   A payment of a standing order is billed by SUMIT, not made on a page.
 *
 * The page stays payable after a decline (test organization), so one checkout may have several
 * attempts. It is paid when exactly one attempt is valid and of exactly the amount asked; two
 * valid attempts are a double charge, reported as such. Granting, holding and refunding are the
 * app's policy, not this adapter's.
 */
import { declineContradiction } from './payment.js';
import type { CheckoutOutcome, CheckoutPayments, SumitMoney, SumitBillingPayment, SumitReportedMoney } from './types.js';

/**
 * A reference this adapter sends: 1 to 1000 characters, no surrounding whitespace, no control
 * characters. Only a payment carrying a well-formed reference other than ours is provably another
 * checkout's.
 */
export function isWellFormedReference(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000 && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
}

/** Another checkout's reference: well formed, and not ours even ignoring case and spacing. */
const isOtherReference = (r: string | null, ours: string) =>
  r !== null && isWellFormedReference(r) && r.trim().toLowerCase() !== ours.trim().toLowerCase();

/** Sorts listed payments by what they say about the checkout `reference`. */
export function classifyCheckoutPayments(reference: string, payments: readonly SumitBillingPayment[]): Pick<CheckoutPayments, 'attempts' | 'unattributed'> {
  return {
    attempts: payments.filter((p) => p.reference === reference),
    // A valid payment of no standing order that is not provably another checkout's may be ours.
    unattributed: payments.filter(
      (p) => p.reference !== reference && p.status === 'succeeded' && p.recurringItemIds.length === 0 && !isOtherReference(p.reference, reference)
    ),
  };
}

/** Why an attempt on our page is not what a page payment can be, or undefined. */
function attemptContradiction(p: SumitBillingPayment): string | undefined {
  if (p.status === 'failed') return declineContradiction(p);
  // A payment billed for a standing order is SUMIT's, not one made on our page.
  if (p.recurringItemIds.length > 0) return `it belongs to standing order(s) ${p.recurringItemIds.join(', ')}`;
  return undefined;
}

/** A real Date's own time, or null. */
function timeOf(d: unknown): number | null {
  try {
    const t = Date.prototype.getTime.call(d);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

const sameMoney = (a: SumitReportedMoney, b: SumitMoney) => a.amountMinor === b.amountMinor && a.currency === b.currency;

/** Judges a checkout's payments against the total its page asked for. */
export function checkoutOutcome(listing: CheckoutPayments, expected: SumitMoney): CheckoutOutcome {
  const contradicted = listing.attempts.filter((p) => attemptContradiction(p) !== undefined);
  const clean = listing.attempts.filter((p) => attemptContradiction(p) === undefined);
  const valid = clean.filter((p) => p.status === 'succeeded');
  const declined = clean.filter((p) => p.status === 'failed');
  // A valid attempt is a fact whatever else the listing could not read.
  if (valid.length > 1) return { status: 'paid_more_than_once', payments: valid };
  const wrong = valid.filter((p) => !sameMoney(p.amount, expected));
  if (wrong.length > 0) return { status: 'paid_wrong_amount', payments: wrong };
  const candidates = [...valid, ...contradicted, ...listing.unattributed];
  if (contradicted.length > 0) {
    const p = contradicted[0]!;
    return { status: 'unknown', reason: `payment ${p.paymentId} carries our reference, but ${attemptContradiction(p)}`, candidates };
  }
  if (listing.unattributed.length > 0) {
    return { status: 'unknown', reason: `${listing.unattributed.length} valid payment(s) without a reference may be ours`, candidates };
  }
  if (listing.complete !== true || listing.unreadable !== 0) {
    return { status: 'unknown', reason: listing.unreadable !== 0 ? `${listing.unreadable} payment(s) could not be read` : 'the listing is incomplete', candidates };
  }
  // Only a complete, readable listing can say nothing else may be ours.
  if (valid.length === 1) return { status: 'paid', payment: valid[0]! };
  const listedFrom = timeOf(listing.listedFrom);
  if (listedFrom === null) return { status: 'unknown', reason: 'the listing has no valid time', candidates };
  return { status: 'not_paid', listedFrom: new Date(listedFrom), declined };
}
