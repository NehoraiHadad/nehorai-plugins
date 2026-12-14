/**
 * What a checkout's payments prove. Pure functions, no I/O.
 *
 * SUMIT's hosted billing page puts our checkout reference on every payment made on it
 * (`Payment.ExternalIdentifier`, swagger 2026-12-14: "Caller-supplied identifier associated with
 * the payment, when available"; seen on the test organization on a declined attempt, 2026-12-14).
 * References are operation keys no other checkout uses, so:
 * - a payment carrying our reference is an attempt on our page (valid or declined);
 * - a payment carrying another well-formed reference is another checkout's;
 * - any other payment that is valid, or that contradicts itself (a decline showing an approval, an
 *   approval showing none), may be ours (that SUMIT always marks a page payment is not verified
 *   yet), so it keeps the outcome open. A clean payment of a standing order is billed by SUMIT,
 *   not made on a page.
 * - an attempt is judged only when it is consistent: approved in Shva's form or cleanly declined,
 *   of no standing order, and dated inside the window listed.
 *
 * The page stays payable after a decline (test organization), so one checkout may have several
 * attempts. It is paid when exactly one attempt is valid and of exactly the amount asked; two
 * valid attempts are a double charge, reported as such. Granting, holding and refunding are the
 * app's policy, not this adapter's.
 */
import { paymentContradiction } from './payment.js';
import type { CheckoutOutcome, CheckoutPayments, SumitMoney, SumitBillingPayment, SumitReportedMoney } from './types.js';

/**
 * A reference this adapter sends: 1 to 1000 characters, no surrounding whitespace, and no control,
 * format or line-separator characters. Only a payment carrying a well-formed reference other than
 * ours is provably another checkout's.
 */
export function isWellFormedReference(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000 && v === v.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
}

/** Another checkout's reference: well formed, and not ours even ignoring case. */
const isOtherReference = (r: string | null, ours: string) => r !== null && isWellFormedReference(r) && r.toLowerCase() !== ours.toLowerCase();

/** A payment SUMIT billed for a standing order, saying nothing against itself. */
const isCleanStandingOrderPayment = (p: SumitBillingPayment) => p.recurringItemIds.length > 0 && p.reference === null && paymentContradiction(p) === undefined;

/** Sorts listed payments by what they say about the checkout `reference`. */
export function classifyCheckoutPayments(reference: string, payments: readonly SumitBillingPayment[]): Pick<CheckoutPayments, 'attempts' | 'unattributed'> {
  return {
    attempts: payments.filter((p) => p.reference === reference),
    unattributed: payments.filter(
      (p) =>
        p.reference !== reference &&
        !isOtherReference(p.reference, reference) &&
        !isCleanStandingOrderPayment(p) &&
        (p.status === 'succeeded' || paymentContradiction(p) !== undefined)
    ),
  };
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

/** Any offset is at most 14 hours from UTC: a date without one is placed within that much. */
const ZONE_SLACK_MS = 14 * 3_600_000;

/** Whether a payment's date can lie in the window, whatever zone a date without an offset means. */
function datedInWindow(p: SumitBillingPayment, from: number, to: number): boolean {
  if (p.date === null) return false;
  const hasOffset = /(?:Z|[+-]\d{2}:\d{2})$/.test(p.date);
  const t = Date.parse(hasOffset ? p.date : `${p.date}Z`);
  if (!Number.isFinite(t)) return false;
  const slack = hasOffset ? 0 : ZONE_SLACK_MS;
  return t + slack >= from && t - slack <= to;
}

/** Why an attempt on our page is not what a page payment can be, or undefined. */
function attemptContradiction(p: SumitBillingPayment, from: number, to: number): string | undefined {
  const own = paymentContradiction(p);
  if (own) return own;
  // A payment billed for a standing order is SUMIT's, not one made on our page.
  if (p.recurringItemIds.length > 0) return `it belongs to standing order(s) ${p.recurringItemIds.join(', ')}`;
  if (!datedInWindow(p, from, to)) return `its date ${p.date ?? '(none)'} is outside the window listed`;
  return undefined;
}

const sameMoney = (a: SumitReportedMoney, b: SumitMoney) => a.amountMinor === b.amountMinor && a.currency === b.currency;

/** Judges a checkout's payments against the total its page asked for. */
export function checkoutOutcome(listing: CheckoutPayments, expected: SumitMoney): CheckoutOutcome {
  const from = timeOf(listing.window?.from);
  const to = timeOf(listing.window?.to);
  const listedFrom = timeOf(listing.listedFrom);
  if (from === null || to === null || listedFrom === null) return { status: 'unknown', reason: 'the listing has no valid times', candidates: [...listing.attempts, ...listing.unattributed] };
  const why = (p: SumitBillingPayment) => attemptContradiction(p, from, to);
  const contradicted = listing.attempts.filter((p) => why(p) !== undefined);
  const clean = listing.attempts.filter((p) => why(p) === undefined);
  const valid = clean.filter((p) => p.status === 'succeeded');
  const declined = clean.filter((p) => p.status === 'failed');
  // Valid attempts are facts whatever else the listing could not read; one payment listed twice
  // is one payment.
  const validIds = new Set(valid.map((p) => p.paymentId));
  if (validIds.size > 1) return { status: 'paid_more_than_once', payments: valid };
  const wrong = valid.filter((p) => !sameMoney(p.amount, expected));
  if (wrong.length > 0) return { status: 'paid_wrong_amount', payments: wrong };
  const candidates = [...valid, ...contradicted, ...listing.unattributed];
  if (contradicted.length > 0) {
    const p = contradicted[0]!;
    return { status: 'unknown', reason: `payment ${p.paymentId} carries our reference, but ${why(p)}`, candidates };
  }
  if (listing.unattributed.length > 0) {
    return { status: 'unknown', reason: `${listing.unattributed.length} payment(s) without our reference may be ours`, candidates };
  }
  if (listing.complete !== true || listing.unreadable !== 0) {
    return { status: 'unknown', reason: listing.unreadable !== 0 ? `${listing.unreadable} payment(s) could not be read` : 'the listing is incomplete', candidates };
  }
  // Only a complete, readable listing can say nothing else may be ours.
  if (valid.length > 0) return valid.length === 1 ? { status: 'paid', payment: valid[0]! } : { status: 'unknown', reason: 'one payment listed twice', candidates };
  return { status: 'not_paid', listedFrom: new Date(listedFrom), declined };
}
