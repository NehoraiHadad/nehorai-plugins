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
import { factProblem, judgedStatus, paymentContradiction } from './payment.js';
import { snapshot } from './plain.js';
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

/** A reference that is certainly another checkout's: well formed, and ours in no case. */
export const isOtherReference = (r: string | null, ours: string) => r !== null && isWellFormedReference(r) && r.toLowerCase() !== ours.toLowerCase();

/** Why a payment proves nothing either way, or undefined. Checked on SUMIT's own fields, whoever built the fact. */
const unclearWhy = (p: SumitBillingPayment) => paymentContradiction(p) ?? (judgedStatus(p) === 'unknown' ? `its status ${p.status} is not what its fields prove` : undefined);

/** A listed payment SUMIT billed for a standing order, saying nothing against itself. */
const isCleanStandingOrderPayment = (p: SumitBillingPayment) => p.recurringItemIds.length > 0 && p.reference === null && paymentContradiction(p, { listed: true }) === undefined;

/**
 * Attempts of ours the listing shows as valid without their authorization number (payments/list
 * leaves it out, recorded 2026-12-15): payments/get must be read for each before it is judged. An
 * id listed in versions that differ is undecided whatever a second read says.
 */
export function attemptsToRead(reference: string, payments: readonly SumitBillingPayment[]): string[] {
  const differ = differingIds(payments);
  return [...new Set(payments.filter((p) => p.reference === reference && p.validPayment && p.authNumber === null && !differ.has(p.paymentId)).map((p) => p.paymentId))];
}

/**
 * The listing with one payment read whole. When the whole payment says what its row says, and adds
 * only what a listing leaves out (authorization number, document, and the status they prove), it
 * replaces the row. Otherwise both stay, as versions that differ.
 */
export function withWholePayment(payments: readonly SumitBillingPayment[], whole: SumitBillingPayment): SumitBillingPayment[] {
  const same = (row: SumitBillingPayment) =>
    JSON.stringify({ ...row, status: whole.status, authNumber: row.authNumber ?? whole.authNumber, documentId: row.documentId ?? whole.documentId }) === JSON.stringify(whole);
  const rows = payments.filter((p) => p.paymentId === whole.paymentId);
  return rows.every(same) ? payments.map((p) => (p.paymentId === whole.paymentId ? whole : p)) : [...payments, whole];
}

/** Sorts listed payments by what they say about the checkout `reference` (well formed: the caller checks). */
export function classifyCheckoutPayments(reference: string, payments: readonly SumitBillingPayment[]): Pick<CheckoutPayments, 'attempts' | 'unattributed'> {
  if (!isWellFormedReference(reference)) return { attempts: [], unattributed: [...payments] };
  // An id listed in versions that differ (another reference, another state) may be ours in any of
  // them: every version of it stays in view.
  const differ = differingIds(payments);
  return {
    attempts: payments.filter((p) => p.reference === reference),
    unattributed: payments.filter(
      (p) =>
        p.reference !== reference &&
        (differ.has(p.paymentId) ||
          (
        !isOtherReference(p.reference, reference) &&
        !isCleanStandingOrderPayment(p) &&
        (p.validPayment || judgedStatus(p) !== 'failed')))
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
function attemptContradiction(p: SumitBillingPayment, from: number, to: number, customer: string | undefined, differ: Set<string>): string | undefined {
  if (differ.has(p.paymentId)) return 'another version of it is listed, or may be among the rows that could not be read';
  const own = unclearWhy(p);
  if (own) return own;
  // A payment billed for a standing order is SUMIT's, not one made on our page.
  if (p.recurringItemIds.length > 0) return `it belongs to standing order(s) ${p.recurringItemIds.join(', ')}`;
  if (!datedWithin(p.date, from, to)) return p.date === null ? 'it has no date' : 'its date is not inside the window listed';
  if (customer !== undefined && p.customerId !== customer) return `it is for customer ${p.customerId ?? '(none)'}, not ${customer}`;
  return undefined;
}

const sameMoney = (a: SumitReportedMoney, b: SumitMoney) => a.amountMinor === b.amountMinor && a.currency === b.currency;

/** One entry per payment id, the first version (versions that differ are contradicted first). */
function byId(ps: readonly SumitBillingPayment[]): SumitBillingPayment[] {
  const first = new Map<string, SumitBillingPayment>();
  for (const p of ps) if (!first.has(p.paymentId)) first.set(p.paymentId, p);
  return [...first.values()];
}

/** Ids listed more than once in versions that differ: which one is true is not known. */
function differingIds(ps: readonly SumitBillingPayment[]): Set<string> {
  const seen = new Map<string, string>();
  const differ = new Set<string>();
  for (const p of ps) {
    const text = JSON.stringify(p);
    const before = seen.get(p.paymentId);
    if (before === undefined) seen.set(p.paymentId, text);
    else if (before !== text) differ.add(p.paymentId);
  }
  return differ;
}

/**
 * Judges a checkout's payments against the total its page asked for. `customerId`: the SUMIT
 * customer the page was opened for, when the app knows it (one customer per user); without it,
 * attempts must still agree on one customer.
 */
export function checkoutOutcome(given: CheckoutPayments, expected: SumitMoney, options: { customerId?: string } = {}): CheckoutOutcome {
  // Judged on a plain copy: no getter, Proxy or overridden method of the caller's decides it.
  const listing = snapshot(given);
  const customerId = snapshot(options)?.customerId;
  if (listing === null || !Array.isArray(listing.attempts) || !Array.isArray(listing.unattributed)) {
    return { status: 'unknown', reason: 'the listing is not plain data', candidates: [] };
  }
  if (customerId !== undefined && (typeof customerId !== 'string' || customerId === '')) return { status: 'unknown', reason: 'the expected customer is not an id', candidates: [] };
  // Every entry is a payment fact in form (a hole, a missing field, an undefined is never "none").
  const facts = [...listing.attempts, ...listing.unattributed];
  const malformed = facts.map((p, i) => [i, factProblem(p)] as const).filter(([, why]) => why !== undefined);
  if (malformed.length > 0) {
    const good = facts.filter((p) => factProblem(p) === undefined);
    return { status: 'unknown', reason: `${malformed.length} entr(ies) are not payment facts: ${malformed[0]![1]}`, candidates: good };
  }
  const from = timeOf(listing.window?.from);
  const to = timeOf(listing.window?.to);
  const listedFrom = timeOf(listing.listedFrom);
  const everything = [...listing.attempts, ...listing.unattributed];
  if (from === null || to === null || listedFrom === null) return { status: 'unknown', reason: 'the listing has no valid times', candidates: everything };
  const customers = new Set(listing.attempts.map((p) => p.customerId));
  if (customers.size > 1) return { status: 'unknown', reason: `attempts on one page name customers ${[...customers].join(', ')}`, candidates: everything };
  // Versions of one id anywhere in the listing: one carrying another reference is still this id.
  const differ = differingIds(facts);
  // A row that could not be read may be another version of any payment it could be: of the one
  // its id names, or, when its id could not be read either, of every one.
  const unreadableIds = listing.unreadableIds;
  if (!Array.isArray(unreadableIds) || !unreadableIds.every((id) => typeof id === 'string')) return { status: 'unknown', reason: 'the listing does not say which rows could not be read', candidates: everything };
  const unreadable = typeof listing.unreadable === 'number' ? listing.unreadable : Number.NaN;
  const idless = !(unreadable >= unreadableIds.length);
  // Rows never read (a listing cut short) are rows whose ids are unknown: they may be versions of
  // any payment read, exactly as an unreadable row without an id.
  const unseen = listing.complete !== true;
  const shadowed = (id: string) => unreadableIds.includes(id) || unreadable > unreadableIds.length || idless || unseen;
  for (const p of facts) if (shadowed(p.paymentId)) differ.add(p.paymentId);
  const why = (p: SumitBillingPayment) => attemptContradiction(p, from, to, customerId, differ);
  const contradicted = listing.attempts.filter((p) => why(p) !== undefined);
  const clean = listing.attempts.filter((p) => why(p) === undefined);
  // A payment listed twice is one payment: judged once.
  const valid = byId(clean.filter((p) => judgedStatus(p) === 'succeeded'));
  const declined = byId(clean.filter((p) => judgedStatus(p) === 'failed'));
  // An attempt of ours that contradicts itself may be any of them: no money outcome is decided
  // beside it. Valid attempts are decided only when no row left unread may be another version of
  // them (see shadowed); otherwise they stay candidates of an `unknown` outcome.
  const candidates = [...valid, ...contradicted, ...listing.unattributed];
  if (contradicted.length > 0) {
    const p = contradicted[0]!;
    return { status: 'unknown', reason: `payment ${p.paymentId} carries our reference, but ${why(p)}`, candidates };
  }
  if (valid.length > 1) return { status: 'paid_more_than_once', payments: valid };
  const wrong = valid.filter((p) => !sameMoney(p.amount, expected));
  if (wrong.length > 0) return { status: 'paid_wrong_amount', payments: wrong };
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
