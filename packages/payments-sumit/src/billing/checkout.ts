/**
 * What a checkout's payments prove. Pure functions, no I/O.
 *
 * SUMIT's hosted billing page puts our checkout reference on every payment made on it
 * (`Payment.ExternalIdentifier`, swagger 2026-12-14: "Caller-supplied identifier associated with
 * the payment, when available"; seen on the test organization on a declined attempt, 2026-12-14).
 * References are operation keys no other checkout uses, so:
 * - a payment carrying our reference is an attempt on our page (valid or declined);
 * - a payment carrying any other readable identifier is another checkout's, and one billed for a
 *   standing order was not made on a page;
 * - any other payment that may have moved money keeps the outcome open when its amount is the total
 *   the page asked for, or cannot be read (that SUMIT always marks a page payment is not verified).
 * - an attempt is judged only when it is consistent: approved in Shva's form or cleanly declined,
 *   of no standing order, dated inside the window listed, and for the one customer the page was
 *   opened for (every attempt names the same customer, and the expected one when the app knows it).
 *
 * The page stays payable after a decline (test organization), so one checkout may have several
 * attempts. It is paid when exactly one attempt is valid and of exactly the amount asked; two
 * valid attempts are a double charge, reported as such. Granting, holding and refunding are the
 * app's policy, not this adapter's.
 */
import { approvalSign, completesRow, factProblem, isId, judgedStatus, paymentContradiction } from './payment.js';
import { snapshot } from './plain.js';
import { JsonNumber, JsonObject, field, type JsonTree } from './json.js';
import { DOCUMENT_CURRENCY, datedWithin, hundredths, is, readBool, readEnum, readId, readIdList, readString, valueOrNull } from './read.js';
import type { CheckoutOutcome, CheckoutPayments, SumitMoney, SumitBillingPayment, SumitReportedMoney, UnreadRow } from './types.js';

/**
 * A reference this adapter sends: 1 to 1000 printable ASCII characters (space included), with no
 * space at either end. ASCII keeps "the same reference in another case" exact: only A-Z fold.
 */
export function isWellFormedReference(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000 && /^[\x20-\x7e]+$/.test(v) && v === v.trim();
}

/**
 * An identifier that is certainly not ours: our page always sends our reference, so any readable
 * text that is not it, in any case and with space around it, was sent by something else. Blank text
 * says nothing, and text with a replacement, control or direction character may be ours, damaged.
 */
export function referenceKey(r: string | null): string | null {
  const text = r?.trim() ?? '';
  if (!text || /[\ufffd\p{C}]/u.test(text)) return null;
  return text.replace(/[A-Z]/g, c => c.toLowerCase());
}

export function isOtherReference(r: string | null, ours: string): boolean {
  const key = referenceKey(r);
  return key !== null && key !== referenceKey(ours);
}

/** Why a payment proves nothing either way, or undefined. Checked on SUMIT's own fields, whoever built the fact. */
const unclearWhy = (p: SumitBillingPayment) => paymentContradiction(p) ?? (judgedStatus(p) === 'unknown' ? `its status ${p.status} is not what its fields prove` : undefined);

/**
 * Attempts of ours the listing shows as valid: payments/get is read for each before it is judged,
 * whatever its row states (payments/list leaves out the authorization number, recorded
 * 2026-12-15). An id listed in versions that differ is undecided whatever a second read says.
 */
export function attemptsToRead(reference: string, payments: readonly SumitBillingPayment[]): string[] {
  const differ = differingIds(payments);
  return [...new Set(payments.filter((p) => p.reference === reference && p.validPayment && !differ.has(p.paymentId)).map((p) => p.paymentId))];
}

/**
 * The listing with one payment read whole. When the whole payment says what its row says, and adds
 * only what a listing leaves out (authorization number, document, and the status they prove), it
 * replaces the row. Otherwise both stay, as versions that differ.
 */
export function withWholePayment(payments: readonly SumitBillingPayment[], whole: SumitBillingPayment): SumitBillingPayment[] {
  const rows = payments.filter((p) => p.paymentId === whole.paymentId);
  return rows.every((row) => completesRow(row, whole)) ? payments.map((p) => (p.paymentId === whole.paymentId ? whole : p)) : [...payments, whole];
}

/**
 * Sorts listed payments by what they say about the checkout `reference` (well formed: the caller
 * checks). `unattributed` holds what only the checkout's total can still tell apart.
 */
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
        (differ.has(p.paymentId) || (!isOtherReference(p.reference, reference) && p.recurringItemIds.length === 0 && approvalSign(p) !== undefined))
    ),
  };
}

/**
 * What a row that could not be read whole still says on its own (see UnreadRow), for the checkout
 * `reference`. A part that cannot be read never rules the row out.
 */
export function unreadRow(raw: JsonTree, reference: string): UnreadRow {
  const p = (key: string) => (raw instanceof JsonObject ? field(raw, key) : undefined);
  const amount = p('Amount');
  // From the text: a negative amount is no payment's, but it is certainly not a page's total.
  const minor = amount instanceof JsonNumber ? Number(hundredths(amount.literal) ?? Number.NaN) : Number.NaN;
  const row = {
    paymentId: valueOrNull(readId(p('ID'))),
    amountMinor: Number.isSafeInteger(minor) ? minor : null,
    currency: valueOrNull(readEnum(p('Currency'), DOCUMENT_CURRENCY)),
  };
  const named = valueOrNull(readString(p('ExternalIdentifier')));
  if (named === reference) return { ...row, ours: 'maybe' };
  const orders = valueOrNull(readIdList(p('RecurringCustomerItemIDs')));
  if (isOtherReference(named, reference) || (orders !== null && orders.length > 0)) return { ...row, ours: 'no' };
  const said = {
    auth: readString(p('AuthNumber')),
    document: readId(p('DocumentID')),
    status: readString(p('Status')),
    description: readString(p('StatusDescription')),
  };
  const declined =
    is(readBool(p('ValidPayment')), false) &&
    Object.values(said).every((r) => r.state !== 'unreadable') &&
    approvalSign({
      validPayment: false,
      authNumber: valueOrNull(said.auth),
      documentId: valueOrNull(said.document),
      providerStatus: valueOrNull(said.status),
      providerStatusDescription: valueOrNull(said.description),
    }) === undefined;
  return { ...row, ours: declined ? 'no' : 'by_total' };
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

/** Whether an amount may be `expected`: each of its parts equals it or could not be read. */
const mayBeMoney = (a: { amountMinor: number | null; currency: string | null }, expected: SumitMoney) =>
  (a.amountMinor === null || a.amountMinor === expected.amountMinor) && (a.currency === null || a.currency === expected.currency);

/** Whether a value is an UnreadRow in form: the listing may be one the app stored or built. */
function isUnreadRow(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const { paymentId, ours, amountMinor, currency } = v as Record<string, unknown>;
  return (
    (paymentId === null || isId(paymentId)) &&
    (ours === 'maybe' || ours === 'by_total' || ours === 'no') &&
    (amountMinor === null || Number.isSafeInteger(amountMinor)) &&
    (currency === null || typeof currency === 'string')
  );
}

const sameMoney = (a: SumitReportedMoney, b: SumitMoney) => a.amountMinor === b.amountMinor && a.currency === b.currency;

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
 * Internal to the two checkout APIs. `expected`: the total the page asked for, without which a
 * payment that does not carry our reference cannot be told from ours. Keep every contradicted
 * version for outcome candidates.
 */
export function judgeListing(given: CheckoutPayments, expected: SumitMoney, options: { customerId?: string } = {}) {
  const invalid = (reason: string, candidates: SumitBillingPayment[] = [], attempts: SumitBillingPayment[] = []) => ({
    status: 'unknown' as const, reason, candidates, complete: false, listedFrom: null,
    attempts: attempts.map((payment) => ({ payment, status: 'unknown' as const })),
  });
  // Judged on a plain copy: no getter, Proxy or overridden method of the caller's decides it.
  const listing = snapshot(given);
  // In form only, not "can SUMIT sell it": an order no page could be opened for must still close.
  const { amountMinor, currency } = expected ?? {};
  const total = Number.isSafeInteger(amountMinor) && amountMinor > 0 && /^[A-Z]{3}$/.test(currency) ? { amountMinor, currency } : null;
  const customerId = snapshot(options)?.customerId;
  if (listing === null || !Array.isArray(listing.attempts) || !Array.isArray(listing.unattributed)) {
    return invalid('the listing is not plain data');
  }
  if (customerId !== undefined && (typeof customerId !== 'string' || customerId === '')) return invalid('the expected customer is not an id');
  if (total === null) return invalid('the total the page asked for is not an amount');
  // Every entry is a payment fact in form (a hole, a missing field, an undefined is never "none").
  const facts = [...listing.attempts, ...listing.unattributed];
  const malformed = facts.map(factProblem).filter((why) => why !== undefined);
  if (malformed.length > 0) {
    const good = (p: SumitBillingPayment) => factProblem(p) === undefined;
    return invalid(`${malformed.length} entr(ies) are not payment facts: ${malformed[0]}`, facts.filter(good), listing.attempts.filter(good));
  }
  const from = timeOf(listing.window?.from);
  const to = timeOf(listing.window?.to);
  const listedFrom = timeOf(listing.listedFrom);
  if (from === null || to === null || listedFrom === null) return invalid('the listing has no valid times', facts, listing.attempts);
  const customers = new Set(listing.attempts.map((p) => p.customerId));
  const conflict = customers.size > 1 ? `attempts on one page name customers ${[...customers].join(', ')}` : undefined;
  const { unread } = listing;
  if (!Array.isArray(unread) || !unread.every(isUnreadRow)) {
    return invalid(conflict ?? 'the listing does not say which rows could not be read', facts, listing.attempts);
  }

  // An unread row may be another version of the payment its id names.
  const differ = differingIds(facts);
  for (const { paymentId } of unread) if (paymentId !== null) differ.add(paymentId);
  const unattributed = listing.unattributed.filter((p) => differ.has(p.paymentId) || mayBeMoney(p.amount, total));
  const open = unread.filter((r) => r.paymentId === null || r.ours === 'maybe' || (r.ours === 'by_total' && mayBeMoney(r, total)));
  // A missing page, or an unread row that may be ours, could contradict any attempt.
  const shadowAll = listing.complete !== true || open.length > 0;
  if (shadowAll) for (const p of listing.attempts) differ.add(p.paymentId);

  const contradicted: SumitBillingPayment[] = [];
  let reason: string | undefined;
  const attempts: Array<{ payment: SumitBillingPayment; status: SumitBillingPayment['status'] }> = [];
  const seen = new Set<string>();
  for (const payment of listing.attempts) {
    const why = attemptContradiction(payment, from, to, customerId, differ);
    if (why !== undefined) {
      contradicted.push(payment);
      reason ??= `payment ${payment.paymentId} carries our reference, but ${why}`;
    }
    // Core merges versions by id but must see every customer, including conflicts on one id.
    const key = `${payment.paymentId}:${payment.customerId}`;
    if (!seen.has(key)) attempts.push({ payment, status: why === undefined ? payment.status : 'unknown' });
    seen.add(key);
  }
  const complete = !conflict && !reason && !shadowAll && unattributed.length === 0;
  return { status: 'judged' as const, listing, total, listedFrom, unattributed, open, facts, conflict, attempts, contradicted, reason, complete };
}

/**
 * Judges a checkout's payments against the total its page asked for. `customerId`: the SUMIT
 * customer the page was opened for, when the app knows it (one customer per user); without it,
 * attempts must still agree on one customer.
 */
export function checkoutOutcome(given: CheckoutPayments, expected: SumitMoney, options: { customerId?: string } = {}): CheckoutOutcome {
  const result = judgeListing(given, expected, options);
  if (result.status === 'unknown') return { status: 'unknown', reason: result.reason, candidates: result.candidates };
  const { listing, total, listedFrom, unattributed, open, facts, conflict, attempts, contradicted, reason } = result;
  if (conflict) return { status: 'unknown', reason: conflict, candidates: facts };
  const valid = attempts.filter((a) => a.status === 'succeeded').map((a) => a.payment);
  const declined = attempts.filter((a) => a.status === 'failed').map((a) => a.payment);
  // An attempt of ours that contradicts itself may be any of them: no money outcome is decided
  // beside it. Valid attempts are decided only when no row left unread may be another version of
  // them (see shadowAll); otherwise they stay candidates of an `unknown` outcome.
  const candidates = [...valid, ...contradicted, ...unattributed];
  if (reason) return { status: 'unknown', reason, candidates };
  if (valid.length > 1) return { status: 'paid_more_than_once', payments: valid };
  const wrong = valid.filter((p) => !sameMoney(p.amount, total));
  if (wrong.length > 0) return { status: 'paid_wrong_amount', payments: wrong };
  if (unattributed.length > 0) {
    return { status: 'unknown', reason: `${unattributed.length} payment(s) without our reference may be ours`, candidates };
  }
  if (listing.complete !== true || open.length > 0) {
    return { status: 'unknown', reason: open.length > 0 ? `${open.length} payment(s) that may be ours could not be read` : 'the listing is incomplete', candidates };
  }
  // Only a complete listing with no unread row that may be ours can say nothing else is.
  if (valid.length === 1) return { status: 'paid', payment: valid[0]! };
  return { status: 'not_paid', listedFrom: new Date(listedFrom), declined };
}
