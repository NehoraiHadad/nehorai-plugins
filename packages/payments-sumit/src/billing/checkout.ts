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
import { approvalSign, completesRow, factProblem, judgedStatus, paymentContradiction } from './payment.js';
import { snapshot } from './plain.js';
import { JsonNumber, JsonObject, field, type JsonTree } from './json.js';
import { DOCUMENT_CURRENCY, datedWithin, hundredths, is, readBool, readEnum, readId, readIdList, readString, valueOrNull } from './read.js';
import type { CheckoutOutcome, CheckoutPayments, SumitMoney, SumitBillingPayment, SumitReportedMoney, UnreadCandidate } from './types.js';

/**
 * A reference this adapter sends: 1 to 1000 printable ASCII characters (space included), with no
 * space at either end. ASCII keeps "the same reference in another case" exact: only A-Z fold.
 */
export function isWellFormedReference(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 1000 && /^[\x20-\x7e]+$/.test(v) && v === v.trim();
}

/** The text of an identifier without case, or anything around it that shows nothing (spaces, control and direction marks). */
function folded(r: string): string {
  const silent = (i: number) => /[\s\p{C}]/u.test(r.charAt(i));
  let from = 0;
  let to = r.length;
  while (from < to && silent(from)) from++;
  while (to > from && silent(to - 1)) to--;
  return r.slice(from, to).toUpperCase().toLowerCase();
}

/** Whether an identifier shows any text. */
const saysReference = (r: string) => folded(r) !== '';

/**
 * An identifier that is certainly not ours: our page always sends our reference, so any text that
 * is not it, in any case and with any space around it, was sent by something else. Blank says nothing.
 */
export const isOtherReference = (r: string | null, ours: string) => r !== null && saysReference(r) && folded(r) !== folded(ours);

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
        (differ.has(p.paymentId) ||
          (!isOtherReference(p.reference, reference) && p.recurringItemIds.length === 0 && approvalSign(p) !== undefined))
    ),
  };
}

/**
 * What a row that could not be read whole still says on its own, for a checkout whose listing it is
 * in: its id, whether it is certainly not money paid on our page (`elsewhere`), and otherwise what
 * the page's total can still tell (`candidate`, decided by judgeListing). A part that cannot be
 * read never rules the row out. With neither, the row may be an attempt of ours.
 */
export function unreadRow(raw: JsonTree, ours: string): { id: string | null; elsewhere: boolean; candidate: UnreadCandidate | null } {
  if (!(raw instanceof JsonObject)) return { id: null, elsewhere: false, candidate: null };
  const p = (key: string) => field(raw, key);
  const id = valueOrNull(readId(p('ID')));
  const reference = readString(p('ExternalIdentifier'));
  if (reference.state === 'value' && isOtherReference(reference.value, ours)) return { id, elsewhere: true, candidate: null };
  // Text that is not another's is ours, or ours in another form: an attempt that could not be read.
  if (id === null || (reference.state === 'value' && saysReference(reference.value))) return { id, elsewhere: false, candidate: null };
  const orders = readIdList(p('RecurringCustomerItemIDs'));
  if (orders.state === 'value' && orders.value.length > 0) return { id, elsewhere: true, candidate: null };
  const said = {
    valid: readBool(p('ValidPayment')),
    auth: readString(p('AuthNumber')),
    document: readId(p('DocumentID')),
    status: readString(p('Status')),
    description: readString(p('StatusDescription')),
  };
  const declined =
    is(said.valid, false) &&
    Object.values(said).every((r) => r.state !== 'unreadable') &&
    approvalSign({
      validPayment: false,
      authNumber: valueOrNull(said.auth),
      documentId: valueOrNull(said.document),
      providerStatus: valueOrNull(said.status),
      providerStatusDescription: valueOrNull(said.description),
    }) === undefined;
  if (declined) return { id, elsewhere: true, candidate: null };
  // A negative amount is no payment's (readAmount refuses it), but it is certainly not a page's total.
  const amount = p('Amount');
  const minor = amount instanceof JsonNumber ? Number(hundredths(amount.literal) ?? Number.NaN) : Number.NaN;
  return {
    id,
    elsewhere: false,
    candidate: { paymentId: id, amountMinor: Number.isSafeInteger(minor) ? minor : null, currency: valueOrNull(readEnum(p('Currency'), DOCUMENT_CURRENCY)) },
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

/** Whether an amount may be `expected`: each of its parts equals it or could not be read. */
const mayBeMoney = (a: { amountMinor: number | null; currency: string | null }, expected: SumitMoney) =>
  (a.amountMinor === null || a.amountMinor === expected.amountMinor) && (a.currency === null || a.currency === expected.currency);

const isCandidate = (c: unknown): c is UnreadCandidate => {
  if (!c || typeof c !== 'object') return false;
  const { paymentId, amountMinor, currency } = c as Record<string, unknown>;
  return typeof paymentId === 'string' && (amountMinor === null || Number.isSafeInteger(amountMinor)) && (currency === null || typeof currency === 'string');
};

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
  const total = snapshot(expected);
  const customerId = snapshot(options)?.customerId;
  if (listing === null || !Array.isArray(listing.attempts) || !Array.isArray(listing.unattributed)) {
    return invalid('the listing is not plain data');
  }
  if (customerId !== undefined && (typeof customerId !== 'string' || customerId === '')) return invalid('the expected customer is not an id');
  if (!total || !Number.isSafeInteger(total.amountMinor) || typeof total.currency !== 'string') return invalid('the total the page asked for is not an amount and a currency');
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
  const { unreadableIds, unreadable, unreadCandidates } = listing;
  if (!Array.isArray(unreadableIds) || !unreadableIds.every((id) => typeof id === 'string') || !Array.isArray(unreadCandidates) || !unreadCandidates.every(isCandidate)) {
    return invalid(conflict ?? 'the listing does not say which rows could not be read', facts, listing.attempts);
  }

  // A row of another amount than the page asked for is not ours. Its id still is: it may be another
  // version of the payment that id names.
  const elsewhere = [...unreadableIds, ...unreadCandidates.filter((c) => !mayBeMoney(c, total)).map((c) => c.paymentId)];
  const differ = differingIds(facts);
  for (const id of elsewhere) differ.add(id);
  const unattributed = listing.unattributed.filter((p) => differ.has(p.paymentId) || mayBeMoney(p.amount, total));
  // A missing page, or an unread row that may be ours or has no known id, could contradict any attempt.
  const unread = unreadable - elsewhere.length;
  const shadowAll = listing.complete !== true || unread !== 0;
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
  return { status: 'judged' as const, listing, total, listedFrom, unattributed, unread, facts, conflict, attempts, contradicted, reason, complete };
}

/**
 * Judges a checkout's payments against the total its page asked for. `customerId`: the SUMIT
 * customer the page was opened for, when the app knows it (one customer per user); without it,
 * attempts must still agree on one customer.
 */
export function checkoutOutcome(given: CheckoutPayments, expected: SumitMoney, options: { customerId?: string } = {}): CheckoutOutcome {
  const result = judgeListing(given, expected, options);
  if (result.status === 'unknown') return { status: 'unknown', reason: result.reason, candidates: result.candidates };
  const { listing, total, listedFrom, unattributed, unread, facts, conflict, attempts, contradicted, reason } = result;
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
  if (listing.complete !== true || unread !== 0) {
    return { status: 'unknown', reason: unread !== 0 ? `${unread} payment(s) that may be ours could not be read` : 'the listing is incomplete', candidates };
  }
  // Only a complete listing with no unread row that may be ours can say nothing else is.
  if (valid.length === 1) return { status: 'paid', payment: valid[0]! };
  return { status: 'not_paid', listedFrom: new Date(listedFrom), declined };
}
