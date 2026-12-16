/**
 * The one decision of a one-time payment: from a checkout as stored and what the provider lists
 * under its reference now, what to record, what to fulfil and what to hold. Pure.
 *
 * The return page, the webhook, the sweep and an operator all do the same three steps: list the
 * payments, `decideCheckout`, `commit`. A conflict means someone else wrote first: read the
 * checkout again and decide again on the same observation. So whoever comes first, one payment
 * fulfils the order, and every other payment that moved money is held for a person.
 *
 * Three rules keep that true when listings overlap, fail or contradict each other:
 * - A payment is judged by the newest listing that showed it, whatever order listings finish in.
 *   It is never forgotten, and once seen succeeded it can never pass for a decline.
 * - "There is no payment" is concluded only from a complete listing newer than every other one,
 *   read well after the page expired.
 * - A decided payment is never decided again.
 */
import { initialBalance } from './reversals.js';
import { orderIds, alertEffect, newEffect } from './effects.js';
import {
  paymentKey,
  type Checkout,
  type ClosedReason,
  type HoldReason,
  type PaymentsRecord,
  type ProviderPayment,
  type SeenPayment,
  type Shown,
} from './records.js';

/** What the provider lists under a checkout's reference. Built by the provider's adapter. */
export type CheckoutObservation =
  | {
      status: 'read';
      /** When reading the listing began: it proves nothing about later payments. */
      readAtMs: number;
      /**
       * The listing shows everything that may be this checkout's: every page was read, every row
       * could be read, and no payment without our reference may be ours.
       */
      complete: boolean;
      /** Every payment carrying the reference. `succeeded` and `declined` are definite either way. */
      payments: Array<{ payment: ProviderPayment; shown: Shown }>;
      /**
       * The ids the listing shows on payments that do not carry the reference, or cannot say;
       * `any` when it has a row whose id cannot be read. A payment that an earlier listing showed as
       * this checkout's, and this one shows here, is then unsure. Only ids are compared: leaving
       * this out gives up that check and nothing else.
       */
      listedElsewhere?: readonly string[] | 'any';
    }
  /** The provider could not be read at all. */
  | { status: 'unreadable'; readAtMs: number };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface CheckoutPolicy {
  /** How often to look while the page is payable, or while it cannot be read. */
  sweepEveryMs: number;
  /** Looks after the page expired. */
  afterExpiryMs: readonly number[];
  /** How long after expiry a listing must be read to prove there is no payment. */
  closeAfterMs: number;
  /** Without a complete listing for this long, a person is told. */
  incompleteAlertAfterMs: number;
  /**
   * After the checkout closed or was paid: look this often, for this long after expiry. A payment
   * the provider first lists later than that is found only if something looks the checkout up again,
   * such as its webhook; `decideCheckout` then decides it as usual.
   */
  lateWatchEveryMs: number;
  lateWatchForMs: number;
}

/** Sweeps that run every 5 minutes pick a check due after 4. */
export const DEFAULT_CHECKOUT_POLICY: Readonly<CheckoutPolicy> = Object.freeze({
  sweepEveryMs: 4 * MINUTE_MS,
  afterExpiryMs: Object.freeze([15 * MINUTE_MS, 60 * MINUTE_MS]),
  closeAfterMs: 60 * MINUTE_MS,
  incompleteAlertAfterMs: 3 * HOUR_MS,
  lateWatchEveryMs: DAY_MS,
  lateWatchForMs: 7 * DAY_MS,
});

export interface DecideOptions {
  policy?: CheckoutPolicy;
  /**
   * Ids of payments already recorded for another checkout (`paymentsRecordedElsewhere`).
   * They are never counted here; a person is told.
   */
  recordedElsewhere?: readonly string[];
}

export interface CheckoutDecision {
  checkout: Checkout;
  /** Commit all of them together. */
  writes: PaymentsRecord[];
}

type Judgement = 'valid' | 'wrong_amount' | 'declined' | 'contradicted' | 'undecided';

function judge(seen: SeenPayment, { order }: Checkout): Judgement {
  if (seen.shown === 'unsure') return 'undecided';
  if (seen.shown === 'declined') return seen.everSucceeded ? 'contradicted' : 'declined';
  return seen.payment.amountMinor === order.amountMinor && seen.payment.currency === order.currency ? 'valid' : 'wrong_amount';
}

/**
 * Whether a payment seen here may have moved money and is not decided yet. The buyer is then told
 * "we are checking", never "pay again".
 */
export function hasUndecidedPayment(checkout: Checkout): boolean {
  return checkout.payments.some((seen) => seen.decision === null && judge(seen, checkout) !== 'declined');
}

/** The payment's own fields and nothing else an adapter's object may carry: this is what is stored. */
export const factsOf = (p: ProviderPayment): ProviderPayment => ({
  paymentId: p.paymentId,
  amountMinor: p.amountMinor,
  currency: p.currency,
  date: p.date ?? null,
  customerId: p.customerId ?? null,
  paymentMethodId: p.paymentMethodId ?? null,
  documentId: p.documentId ?? null,
});
const sameFacts = (a: ProviderPayment, b: ProviderPayment) => JSON.stringify(factsOf(a)) === JSON.stringify(factsOf(b));

/** Add what one listing shows of a payment. The result does not depend on the order listings come in. */
export function seeAgain(before: SeenPayment | undefined, payment: ProviderPayment, shown: Shown, atMs: number): SeenPayment {
  const now: SeenPayment = { payment, shown, shownAtMs: atMs, everSucceeded: shown === 'succeeded', decision: null };
  if (before === undefined) return now;
  // Decided: the facts it was decided on stay. Only that it did succeed is still news.
  if (before.decision !== null) return { ...before, everSucceeded: before.everSucceeded || shown === 'succeeded' };
  const everSucceeded = before.everSucceeded || now.everSucceeded;
  if (atMs > before.shownAtMs) return { ...now, everSucceeded };
  if (atMs < before.shownAtMs) return { ...before, everSucceeded };
  const agree = before.shown === shown && sameFacts(before.payment, payment);
  return { ...before, shown: agree ? shown : 'unsure', everSucceeded };
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The earliest payment wins: by the provider's date (none is last), then by id, as a number when it is one. */
function earliestFirst(a: SeenPayment, b: SeenPayment): number {
  const [x, y] = [a.payment, b.payment];
  if (x.date !== y.date) return x.date === null ? 1 : y.date === null ? -1 : compareText(x.date, y.date);
  return x.paymentId.length - y.paymentId.length || compareText(x.paymentId, y.paymentId);
}

function checkObservation(observation: CheckoutObservation, nowMs: number): void {
  const times = [nowMs, observation.readAtMs];
  if (!times.every(Number.isSafeInteger)) throw new TypeError('times must be whole milliseconds');
  if (observation.status !== 'read') return;
  for (const { payment, shown } of observation.payments) {
    if (typeof payment.paymentId !== 'string' || payment.paymentId === '') throw new TypeError('a payment has no id');
    if (!['succeeded', 'declined', 'unsure'].includes(shown)) throw new TypeError(`payment ${payment.paymentId} is shown as ${String(shown)}`);
  }
}

export function decideCheckout(before: Checkout, observation: CheckoutObservation, nowMs: number, options: DecideOptions = {}): CheckoutDecision {
  checkObservation(observation, nowMs);
  const policy = options.policy ?? DEFAULT_CHECKOUT_POLICY;
  const { expiresAtMs } = before.page;
  // A clock ahead of ours must not make every later listing look old.
  const readAtMs = Math.min(observation.readAtMs, nowMs);
  const listed = observation.status === 'read' ? observation.payments.map(({ payment, shown }) => ({ payment: factsOf(payment), shown })) : [];
  // Judged against the version being committed: a payment another listing added meanwhile counts.
  const elsewhere = observation.status === 'read' ? (observation.listedElsewhere ?? []) : [];
  const other = new Set(elsewhere === 'any' ? [] : elsewhere);
  const ours = new Set(listed.map(({ payment }) => payment.paymentId));
  for (const { payment, decision } of before.payments) {
    if (decision !== null || ours.has(payment.paymentId)) continue;
    if (elsewhere === 'any' || other.has(payment.paymentId)) listed.push({ payment, shown: 'unsure' });
  }
  const complete = observation.status === 'read' && observation.complete && listed.every(({ shown }) => shown !== 'unsure');
  // An older listing that finishes late still adds the payments it shows. What it does not show
  // proves nothing: it never closes the checkout, ends the watch or moves the schedule.
  const newest = before.lastReadAtMs === null || readAtMs > before.lastReadAtMs;
  // Of two read at the same time, the one that failed counts.
  const lastReadComplete = newest ? complete : before.lastReadComplete && (complete || readAtMs !== before.lastReadAtMs);

  const byId = new Map(before.payments.map((seen) => [seen.payment.paymentId, { ...seen }]));
  const customers = new Set(before.customerIds);
  for (const { payment, shown } of listed) {
    byId.set(payment.paymentId, seeAgain(byId.get(payment.paymentId), payment, shown, readAtMs));
    customers.add(payment.customerId);
  }

  const next: Checkout = {
    ...before,
    version: before.version + 1,
    payments: [...byId.values()],
    customerIds: [...customers].sort((a, b) => compareText(a ?? '', b ?? '')),
    lastReadAtMs: newest ? readAtMs : before.lastReadAtMs,
    lastReadComplete,
    updatedAtMs: nowMs,
  };
  const records: PaymentsRecord[] = [];

  const tellPerson = (key: string, reason: 'payment_held' | 'payment_recorded_elsewhere' | 'listing_incomplete', paymentId: string | null, detail: string) =>
    records.push(alertEffect(key, { ...orderIds(before.order), reason, checkoutId: before.id, paymentId, detail }, nowMs));
  const record = (seen: SeenPayment, disposition: 'fulfilled' | HoldReason) => {
    const id = paymentKey(before.account, seen.payment.paymentId);
    seen.decision = disposition === 'fulfilled' ? 'fulfilled' : 'held';
    records.push({
      type: 'payment',
      ...initialBalance(seen.everSucceeded),
      id,
      version: 1,
      account: before.account,
      payment: seen.payment,
      subscription: null,
      checkoutId: before.id,
      disposition:
        disposition === 'fulfilled' ? { status: 'fulfilled' } : { status: 'held', hold: { reason: disposition, heldAtMs: nowMs, resolution: null } },
      recordedAtMs: nowMs,
    });
    return id;
  };
  const hold = (reason: HoldReason, payments: SeenPayment[]) => {
    for (const seen of payments) {
      const id = record(seen, reason);
      tellPerson(`hold:${id}`, 'payment_held', seen.payment.paymentId, `${reason} payment on a checkout ${next.state === 'closed' ? `closed as ${next.closedReason}` : next.state}`);
    }
  };
  const win = (seen: SeenPayment) => {
    next.state = 'paid';
    next.closedReason = null;
    next.winningPaymentId = seen.payment.paymentId;
    const id = record(seen, 'fulfilled');
    records.push(newEffect(`fulfil:${id}`, { kind: 'fulfil', checkoutId: before.id, order: before.order, account: before.account, payment: seen.payment }, nowMs));
  };
  const close = (reason: ClosedReason) => {
    next.state = 'closed';
    next.closedReason = reason;
  };

  for (const seen of next.payments) {
    const { paymentId } = seen.payment;
    if (seen.decision !== null || !options.recordedElsewhere?.includes(paymentId)) continue;
    seen.decision = 'elsewhere';
    tellPerson(`elsewhere:${before.id}:${paymentId}`, 'payment_recorded_elsewhere', paymentId, 'this payment is already recorded for another checkout');
  }

  for (const seen of next.payments) {
    const earlier = before.payments.find((b) => b.payment.paymentId === seen.payment.paymentId);
    if (earlier?.decision !== 'held' || earlier.everSucceeded || !seen.everSucceeded) continue;
    // It was held without proof that it moved money, and a person may have dismissed it as none.
    const { paymentId } = seen.payment;
    tellPerson(`confirmed:${paymentKey(before.account, paymentId)}`, 'payment_held', paymentId, 'a payment held as unclear is now listed as succeeded');
  }

  const judged = next.payments.filter((seen) => seen.decision === null).sort(earliestFirst);
  const as = (judgement: Judgement) => judged.filter((seen) => seen.decision === null && judge(seen, before) === judgement);
  const pastClose = readAtMs >= expiresAtMs + policy.closeAfterMs;
  const watchOver = readAtMs >= expiresAtMs + policy.lateWatchForMs;
  // No later listing is expected to settle an undecided payment: the watch is over, or a complete
  // listing read after the page closed does not show it any more. A person decides.
  const unsettled = watchOver || (newest && complete && pastClose);
  const isOpen = () => next.state === 'opening' || next.state === 'open';

  if (customers.size > 1) {
    // A page is opened for one customer. Payments naming two are not all ours, whoever won before.
    const suspect = judged.filter((seen) => judge(seen, before) !== 'declined');
    if (isOpen() && suspect.length > 0) close('held');
    hold('unclear', suspect);
  } else if (isOpen()) {
    const [winner, ...duplicates] = as('valid');
    if (winner !== undefined) {
      win(winner);
      hold('duplicate', duplicates);
    } else if (as('wrong_amount').length > 0 || (pastClose && as('contradicted').length > 0) || (unsettled && as('undecided').length > 0)) {
      close('held');
    } else if (newest && complete && pastClose && judged.every((seen) => judge(seen, before) === 'declined')) {
      close('unpaid');
      records.push(closeEffect(next, nowMs));
    }
  } else if (next.closedReason === 'unpaid' && before.order.latePayment === 'grant' && !next.payments.some((seen) => seen.decision === 'held')) {
    // Nothing was released, so a late payment still fulfils the order, when it is certainly the
    // only one. While that is not certain it waits, and is held once the watch is over.
    const money = judged.filter((seen) => judge(seen, before) !== 'declined');
    const [only] = as('valid');
    if (only !== undefined && money.length === 1) {
      // Only by the newest listing, and only when it shows the payment itself: an older one that
      // finishes late does not know what the newer one showed this payment as.
      if (newest && complete && ours.has(only.payment.paymentId)) win(only);
    } else if (as('undecided').length === 0) {
      hold('duplicate', as('valid'));
    }
    if (watchOver) hold('late', as('valid'));
  } else {
    hold(next.state === 'paid' || next.closedReason === 'held' ? 'duplicate' : 'late', as('valid'));
  }

  if (!isOpen()) {
    hold('wrong_amount', as('wrong_amount'));
    // Money seen and then denied is a person's to decide; so is whatever no listing ever settled.
    hold('unclear', as('contradicted'));
    if (unsettled) hold('unclear', as('undecided'));
  }

  if (newest) {
    next.incompleteSinceMs = complete ? null : (before.incompleteSinceMs ?? nowMs);
    next.incompleteAlerted = complete ? false : before.incompleteAlerted;
    if (next.incompleteSinceMs !== null && !next.incompleteAlerted && nowMs - next.incompleteSinceMs >= policy.incompleteAlertAfterMs) {
      next.incompleteAlerted = true;
      tellPerson(`incomplete:${before.id}:${next.incompleteSinceMs}`, 'listing_incomplete', null, 'no complete listing of this checkout for hours');
    }
  }
  next.nextCheckAtMs = nextCheck(next, readAtMs, nowMs, newest, policy);

  return { checkout: next, writes: [next, ...records] };
}

/** Tells the app its order ended without delivery. At most one per checkout: it closes once. */
export function closeEffect(checkout: Checkout, nowMs: number) {
  const { id, order, closedReason } = checkout;
  return newEffect(`close:${id}`, { kind: 'close', checkoutId: id, order, reason: closedReason! }, nowMs);
}

function nextCheck(checkout: Checkout, readAtMs: number, nowMs: number, newest: boolean, policy: CheckoutPolicy): number | null {
  const { expiresAtMs } = checkout.page;
  const undecided = hasUndecidedPayment(checkout);
  if (!newest) {
    // The newer listing set the schedule; only an ended watch resumes, for what this one added.
    return checkout.nextCheckAtMs ?? (undecided ? nowMs + policy.lateWatchEveryMs : null);
  }
  if (checkout.state === 'opening' || checkout.state === 'open') {
    const afterExpiry = policy.afterExpiryMs.map((offset) => expiresAtMs + offset).find((atMs) => nowMs < atMs);
    const soon = nowMs + policy.sweepEveryMs;
    return !checkout.lastReadComplete || nowMs < expiresAtMs ? soon : (afterExpiry ?? soon);
  }
  if (undecided || !checkout.lastReadComplete) return nowMs + policy.lateWatchEveryMs;
  if (checkout.closedReason === 'not_opened') return null;
  // The last look is read at the end of the watch or later, so the whole window is covered.
  const endMs = expiresAtMs + policy.lateWatchForMs;
  return readAtMs >= endMs ? null : Math.max(nowMs, Math.min(nowMs + policy.lateWatchEveryMs, endMs));
}

/**
 * Take a due checkout for `leaseMs`, so that another sweep run skips it. Null when it is not due.
 * Commit it before looking the checkout up; the decision then sets the real schedule.
 */
export function claimCheckout(checkout: Checkout, nowMs: number, leaseMs: number): Checkout | null {
  if (checkout.nextCheckAtMs === null || checkout.nextCheckAtMs > nowMs) return null;
  return { ...checkout, version: checkout.version + 1, nextCheckAtMs: nowMs + leaseMs };
}
