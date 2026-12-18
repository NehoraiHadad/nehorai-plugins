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
import { DEFAULT_CHECKOUT_POLICY, nextCheck, watchEnd, type CheckoutPolicy } from './checkout-schedule.js';
import { initialRefunds } from './reversal-record.js';
import { initialBalance, type ReversalProof } from './reversals.js';
import { orderIds, alertEffect, newEffect } from './effects.js';
import {
  paymentKey,
  type Checkout,
  type ClosedReason,
  type HoldReason,
  type PaymentsRecord,
  type PaymentFact,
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
      /** A missing part of the listing may still change the evidence for a hold. */
      truncated?: boolean;
      /** Every payment carrying the reference. `succeeded` and `declined` are definite either way. */
      payments: Array<{ payment: ProviderPayment; shown: Shown; refunds?: ReversalProof[]; pendingRefund?: SeenPayment['pendingRefund'] }>;
    }
  /** The provider could not be read at all. */
  | { status: 'unreadable'; readAtMs: number };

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

/** Merge the evidence for one payment from an accepted listing. */
export function seeAgain(before: SeenPayment | undefined, payment: ProviderPayment, shown: Shown, atMs: number): SeenPayment {
  const now: SeenPayment = { payment, shown, shownAtMs: atMs, everSucceeded: shown === 'succeeded', decision: null };
  if (before === undefined) return now;
  // Decided: the facts it was decided on stay. Only that it did succeed is still news.
  if (before.decision !== null) return { ...before, everSucceeded: before.everSucceeded || shown === 'succeeded' };
  const everSucceeded = before.everSucceeded || now.everSucceeded;
  if (atMs > before.shownAtMs) return { ...now, everSucceeded };
  if (atMs < before.shownAtMs) return { ...before, everSucceeded };
  const agree = sameFacts(before.payment, payment) && before.shown === shown;
  return { ...before, shown: agree ? shown : 'unsure', everSucceeded };
}

type ListedPayment = Extract<CheckoutObservation, { status: 'read' }>['payments'][number];

function observePayment(prior: SeenPayment | undefined, row: ListedPayment, atMs: number): SeenPayment {
  const payment = factsOf(row.payment);
  const pending = prior?.pendingRefund === 'full' ? 'full' : row.pendingRefund ?? prior?.pendingRefund;
  if (!pending) return seeAgain(prior, payment, row.shown, atMs);

  const returned = row.refunds?.reduce((sum, proof) => sum + proof.amountMinor, 0);
  const proven = row.shown === 'succeeded' && returned && (pending === 'partial' || returned === payment.amountMinor);
  const seen = seeAgain(prior, payment, proven ? row.shown : 'unsure', atMs);
  // Matching refund details resolve uncertainty even when both reads started in the same millisecond.
  if (proven && (seen.decision || sameFacts(seen.payment, payment))) {
    if (!seen.decision) seen.shown = 'succeeded';
    delete seen.pendingRefund;
  } else {
    seen.pendingRefund = pending;
  }
  return seen;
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
  if (before.lastReadAtMs !== null && readAtMs < before.lastReadAtMs) return { checkout: before, writes: [] };
  const listed = observation.status === 'read' ? observation.payments : [];
  // A contradiction can prevent proof of nonpayment and still require a human decision.
  const canHold = observation.status === 'read' && !observation.truncated;
  const newest = before.lastReadAtMs === null || readAtMs > before.lastReadAtMs;

  const byId = new Map(before.payments.map((seen) => [seen.payment.paymentId, { ...seen }]));
  const customers = new Set(before.customerIds);
  for (const row of listed) {
    const { paymentId, customerId } = row.payment;
    byId.set(paymentId, observePayment(byId.get(paymentId), row, readAtMs));
    customers.add(customerId);
  }
  const pending = [...byId.values()].some(seen => seen.pendingRefund);
  const complete = observation.status === 'read' && observation.complete && !pending && listed.every(({ shown }) => shown !== 'unsure');
  const lastReadComplete = complete && (newest || before.lastReadComplete);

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
  const refunds = new Map(observation.status === 'read'
    ? observation.payments.map(row => [row.payment.paymentId, row.refunds] as const) : []);

  const tellPerson = (key: string, reason: 'payment_held' | 'payment_recorded_elsewhere' | 'listing_incomplete', paymentId: string | null, detail: string) =>
    records.push(alertEffect(key, { ...orderIds(before.order), reason, checkoutId: before.id, paymentId, detail }, nowMs));
  const record = (seen: SeenPayment, disposition: 'fulfilled' | HoldReason) => {
    const id = paymentKey(before.account, seen.payment.paymentId);
    seen.decision = disposition === 'fulfilled' ? 'fulfilled' : 'held';
    const fact: PaymentFact = {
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
    };
    records.push(fact);
    const proofs = refunds.get(seen.payment.paymentId);
    if (proofs?.length) initialRefunds(fact, proofs, records, nowMs);
    return id;
  };
  const hold = (reason: HoldReason, payments: SeenPayment[]) => {
    for (const seen of payments) {
      const id = record(seen, reason);
      tellPerson(`hold:${id}`, 'payment_held', seen.payment.paymentId, `${reason} payment on a checkout ${next.state === 'closed' ? `closed as ${next.closedReason}` : next.state}`);
    }
  };
  const win = (seen: SeenPayment) => {
    const proofs = refunds.get(seen.payment.paymentId);
    if (proofs?.length) {
      if (proofs.reduce((sum, p) => sum + p.amountMinor, 0) === seen.payment.amountMinor) {
        record(seen, 'refunded');
        close('refunded');
        records.push(closeEffect(next, nowMs));
      } else {
        close('held');
        hold('refunded', [seen]);
      }
      return;
    }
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
  const watchOver = readAtMs >= watchEnd(before.page, policy);
  // No later listing is expected to settle an undecided payment: the watch is over, or a complete
  // listing read after the page closed does not show it any more. A person decides.
  const unsettled = watchOver || (newest && complete && pastClose);
  const isOpen = () => next.state === 'opening' || next.state === 'open';

  if (customers.size > 1) {
    // A page is opened for one customer. Preserve conflicting evidence on a partial read,
    // but wait for the missing pages before handing an open checkout to a person.
    if (!isOpen() || canHold) {
      const suspect = judged.filter((seen) => judge(seen, before) !== 'declined');
      if (isOpen() && suspect.length > 0) close('held');
      hold('unclear', suspect);
    }
  } else if (isOpen()) {
    const [winner, ...duplicates] = as('valid');
    if (winner !== undefined && !pending) {
      win(winner);
      hold('duplicate', duplicates);
    } else if (canHold && (
      as('wrong_amount').length > 0 || (pastClose && as('contradicted').length > 0) || (unsettled && as('undecided').length > 0)
    )) {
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
      if (lastReadComplete) win(only);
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
  const reschedule = newest || next.state !== before.state;
  next.nextCheckAtMs = nextCheck(next, nowMs, reschedule, hasUndecidedPayment(next), policy);

  return { checkout: next, writes: [next, ...records] };
}

/** Tells the app its order ended without delivery. At most one per checkout: it closes once. */
export function closeEffect(checkout: Checkout, nowMs: number) {
  const { id, order, closedReason } = checkout;
  return newEffect(`close:${id}`, { kind: 'close', checkoutId: id, order, reason: closedReason! }, nowMs);
}

/**
 * Take a due checkout for `leaseMs`, so that another sweep run skips it. Null when it is not due.
 * Commit it before looking the checkout up; the decision then sets the real schedule.
 */
export function claimCheckout(checkout: Checkout, nowMs: number, leaseMs: number): Checkout | null {
  if (checkout.nextCheckAtMs === null || checkout.nextCheckAtMs > nowMs) return null;
  return { ...checkout, version: checkout.version + 1, nextCheckAtMs: nowMs + leaseMs };
}
