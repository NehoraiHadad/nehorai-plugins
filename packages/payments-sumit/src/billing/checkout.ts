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
 *   of no standing order, dated inside the window listed, and for the one customer the page was
 *   opened for (every attempt names the same customer, and the expected one when the app knows it).
 *
 * The page stays payable after a decline (test organization), so one checkout may have several
 * attempts. It is paid when exactly one attempt is valid and of exactly the amount asked; two
 * valid attempts are a double charge, reported as such. Granting, holding and refunding are the
 * app's policy, not this adapter's.
 */
import { paymentContradiction } from './payment.js';
import { datedWithin } from './read.js';
import type { CheckoutOutcome, CheckoutPayments, SumitMoney, SumitBillingPayment, SumitReportedMoney } from './types.js';

/**
 * A reference this adapter sends: 1 to 1000 printable ASCII characters (space included), with no
 * space at either end. ASCII keeps "the same reference in another case" exact: only A-Z fold.
 * Only a payment carrying a well-formed reference other than ours is provably another checkout's.
 */
export function isWellFormedReference(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000 && /^[\x20-\x7e]+$/.test(v) && v === v.trim();
}

/** Another checkout's reference: well formed, and not ours even ignoring case. */
const isOtherReference = (r: string | null, ours: string) => r !== null && isWellFormedReference(r) && r.toLowerCase() !== ours.toLowerCase();

/** Why a payment proves nothing either way, or undefined. Checked on SUMIT's own fields, whoever built the fact. */
const unclearWhy = (p: SumitBillingPayment) => paymentContradiction(p) ?? (p.status === 'unknown' ? 'its status is unknown' : undefined);

/** A payment SUMIT billed for a standing order, saying nothing against itself. */
const isCleanStandingOrderPayment = (p: SumitBillingPayment) => p.recurringItemIds.length > 0 && p.reference === null && unclearWhy(p) === undefined;

/** Sorts listed payments by what they say about the checkout `reference`. */
export function classifyCheckoutPayments(reference: string, payments: readonly SumitBillingPayment[]): Pick<CheckoutPayments, 'attempts' | 'unattributed'> {
  return {
    attempts: payments.filter((p) => p.reference === reference),
    unattributed: payments.filter(
      (p) =>
        p.reference !== reference &&
        !isOtherReference(p.reference, reference) &&
        !isCleanStandingOrderPayment(p) &&
        (p.validPayment || p.status !== 'failed' || unclearWhy(p) !== undefined)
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

/** Why an attempt on our page is not what a page payment can be, or undefined. */
function attemptContradiction(p: SumitBillingPayment, from: number, to: number, customer: string | undefined): string | undefined {
  const own = unclearWhy(p);
  if (own) return own;
  // A payment billed for a standing order is SUMIT's, not one made on our page.
  if (p.recurringItemIds.length > 0) return `it belongs to standing order(s) ${p.recurringItemIds.join(', ')}`;
  if (!datedWithin(p.date, from, to)) return `its date ${p.date ?? '(none)'} is outside the window listed`;
  if (customer !== undefined && p.customerId !== customer) return `it is for customer ${p.customerId ?? '(none)'}, not ${customer}`;
  return undefined;
}

const sameMoney = (a: SumitReportedMoney, b: SumitMoney) => a.amountMinor === b.amountMinor && a.currency === b.currency;

/** One entry per payment id, first version kept (every version stays among the attempts). */
const byId = (ps: readonly SumitBillingPayment[]) => [...new Map(ps.map((p) => [p.paymentId, p] as const)).values()];

/**
 * Judges a checkout's payments against the total its page asked for. `customerId`: the SUMIT
 * customer the page was opened for, when the app knows it (one customer per user); without it,
 * attempts must still agree on one customer.
 */
export function checkoutOutcome(listing: CheckoutPayments, expected: SumitMoney, options: { customerId?: string } = {}): CheckoutOutcome {
  const from = timeOf(listing.window?.from);
  const to = timeOf(listing.window?.to);
  const listedFrom = timeOf(listing.listedFrom);
  const everything = [...listing.attempts, ...listing.unattributed];
  if (from === null || to === null || listedFrom === null) return { status: 'unknown', reason: 'the listing has no valid times', candidates: everything };
  const customers = new Set(listing.attempts.map((p) => p.customerId));
  if (customers.size > 1) return { status: 'unknown', reason: `attempts on one page name customers ${[...customers].join(', ')}`, candidates: everything };
  const why = (p: SumitBillingPayment) => attemptContradiction(p, from, to, options.customerId);
  const contradicted = listing.attempts.filter((p) => why(p) !== undefined);
  const clean = listing.attempts.filter((p) => why(p) === undefined);
  // A payment listed twice is one payment: judged once.
  const valid = byId(clean.filter((p) => p.status === 'succeeded'));
  const declined = byId(clean.filter((p) => p.status === 'failed'));
  // Valid attempts are facts whatever else the listing could not read.
  if (valid.length > 1) return { status: 'paid_more_than_once', payments: valid };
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
  if (valid.length === 1) return { status: 'paid', payment: valid[0]! };
  return { status: 'not_paid', listedFrom: new Date(listedFrom), declined };
}
