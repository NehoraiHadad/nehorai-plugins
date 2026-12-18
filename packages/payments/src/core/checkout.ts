/**
 * Opening and canceling a checkout. Pure; the caller commits the writes they return, and on a
 * conflict reads again and calls again.
 */
import { accountId } from './provider.js';
import type { Plan } from './subscriptions.js';
import type { MutationResult } from '../types/provider-result.js';
import { closeEffect, hasUndecidedPayment } from './decide.js';
import { DEFAULT_CHECKOUT_POLICY, nextOpenCheck, type CheckoutPolicy } from './checkout-schedule.js';
import { orderIds, alertEffect } from './effects.js';
import { checkoutReference, type Checkout, type Json, type Order, type PaymentsRecord, type ProviderAccount, type ProviderAttempt } from './records.js';

export interface OpenCheckoutInput {
  /** The app's prefix on references ("sc"): 1 to 10 of a-z 0-9. Never changes once used. */
  app: string;
  account: ProviderAccount;
  order: Order;
  /** How long the provider is asked to keep the page payable. */
  validForMs: number;
  /** `storage.latestCheckout(order.id)` */
  latest: Checkout | null;
  nowMs: number;
  policy?: CheckoutPolicy;
}

export type OpenCheckoutDecision =
  /** Commit the writes, then ask the provider for the page, then {@link recordPage}. */
  | { status: 'open'; checkout: Checkout; attempt: ProviderAttempt; writes: PaymentsRecord[] }
  /** The order's page is still payable and the last look at it was good: send the buyer to it again. */
  | { status: 'reuse'; checkout: Checkout; url: string }
  | {
      status: 'refused';
      reason:
        | 'already_paid'
        /** A payment may have been made on the order's page. The sweep settles it; say "we are checking". */
        | 'not_settled'
        /** The order ended and was released. Buying again is a new order. */
        | 'order_closed'
        /** The order is not the one the last page was opened for. A changed purchase is a new order. */
        | 'order_changed';
    };

const openPageKey = (checkoutId: string) => `open_page:${checkoutId}`;

/**
 * Open the order's page. An order's buyer is only ever given one link: a page once given out is
 * never replaced, because it may have been paid where no listing shows it yet. After it expires
 * the order closes as unpaid, and buying again is a new order. Only a page whose link never
 * arrived is asked for again. The new checkout's id follows from the last one's, so of two
 * requests at once one commit wins and the other reads again.
 *
 * Look the latest checkout up and settle it first: a payment just made is then found, and the
 * buyer is not sent to pay again.
 */
export function openCheckout(input: OpenCheckoutInput): OpenCheckoutDecision {
  checkInput(input);
  const { app, account, order, latest, nowMs } = input;
  const writes: PaymentsRecord[] = [];

  if (latest !== null) {
    if (latest.order.id !== order.id) throw new TypeError(`checkout ${latest.id} is not of order ${order.id}`);
    if (latest.state === 'paid') return { status: 'refused', reason: 'already_paid' };
    if (hasUndecidedPayment(latest) || latest.payments.some((seen) => seen.decision !== null)) return { status: 'refused', reason: 'not_settled' };
    if (latest.state === 'closed') return { status: 'refused', reason: 'order_closed' };
    if (accountId(latest.account) !== accountId(account) || canonical(latest.order) !== canonical(order)) return { status: 'refused', reason: 'order_changed' };
    if (latest.state === 'open') {
      const unclear = latest.lastReadAtMs !== null && !latest.lastReadComplete;
      if (unclear || nowMs >= latest.page.expiresAtMs || latest.page.url === null) return { status: 'refused', reason: 'not_settled' };
      return { status: 'reuse', checkout: latest, url: latest.page.url };
    }
    // Still `opening`: nobody was given its link, and recordPage will not give it out any more.
    writes.push({ ...latest, version: latest.version + 1, state: 'closed', closedReason: 'superseded', updatedAtMs: nowMs });
  }

  const sequence = (latest?.sequence ?? 0) + 1;
  const id = `${order.id}.${sequence}`;
  const reference = checkoutReference(app, id);
  const expiresAtMs = nowMs + input.validForMs;
  const page = { url: null, openedAtMs: nowMs, expiresAtMs };
  const checkout: Checkout = {
    type: 'checkout',
    id,
    version: 1,
    account,
    reference,
    order,
    sequence,
    page,
    state: 'opening',
    closedReason: null,
    payments: [],
    winningPaymentId: null,
    customerIds: [],
    lastReadAtMs: null,
    lastReadComplete: false,
    incompleteSinceMs: null,
    incompleteAlerted: false,
    nextCheckAtMs: nextOpenCheck(page, null, input.policy ?? DEFAULT_CHECKOUT_POLICY),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  const attempt: ProviderAttempt = {
    type: 'attempt',
    id: openPageKey(id),
    version: 1,
    account,
    operation: 'open_page',
    terms: { reference, amountMinor: order.amountMinor, currency: order.currency, validForMs: input.validForMs },
    state: 'sent',
    providerIds: {},
    error: null,
    sentAtMs: nowMs,
    answeredAtMs: null,
  };
  return { status: 'open', checkout, attempt, writes: [...writes, checkout, attempt] };
}

/** The provider's page: its link, the total it asks for, and when it stops being payable. */
export interface OpenedPage {
  providerOrderId?: string;
  url: string;
  amountMinor: number;
  currency: string;
  expiresAtMs: number;
}

/**
 * Record what the provider answered to opening a page. `url` is the only link a buyer may be sent
 * to, and only after the writes are committed.
 *
 * A lost answer (`unknown_outcome`) leaves the checkout `opening`, watched by the sweep like an
 * open one: nobody has the link, so it closes unpaid on its own. So does any checkout under which
 * the provider already lists an undecided payment: it is settled first, whatever the answer was.
 */
export function recordPage(
  checkout: Checkout,
  attempt: ProviderAttempt,
  answer: MutationResult<OpenedPage>,
  nowMs: number,
  policy: CheckoutPolicy = DEFAULT_CHECKOUT_POLICY
): { url: string | null; writes: PaymentsRecord[] } {
  if (attempt.id !== openPageKey(checkout.id)) throw new TypeError(`attempt ${attempt.id} did not open checkout ${checkout.id}`);
  const answered = recordAnswer(attempt, answer.ok ? { ok: true, value: {} } : answer, nowMs);
  // Canceled, replaced or settled meanwhile: the link is not given out.
  if (checkout.state !== 'opening' || answered.state === 'unknown') return { url: null, writes: [answered] };

  const undecided = hasUndecidedPayment(checkout);
  const changed = { ...checkout, version: checkout.version + 1, updatedAtMs: nowMs };
  if (answer.ok) {
    const { url, amountMinor, currency, expiresAtMs } = answer.value;
    if (typeof url !== 'string' || url === '' || !Number.isSafeInteger(expiresAtMs)) throw new TypeError('the page has no link or no expiry');
    if (amountMinor === checkout.order.amountMinor && currency === checkout.order.currency) {
      const page = { ...checkout.page, url, expiresAtMs };
      if (answer.value.providerOrderId !== undefined) page.providerOrderId = answer.value.providerOrderId;
      const scheduled = nextOpenCheck(page, checkout.lastReadAtMs, policy);
      const retrying = undecided || (checkout.lastReadAtMs !== null && !checkout.lastReadComplete);
      const nextCheckAtMs = retrying ? Math.min(checkout.nextCheckAtMs ?? scheduled, scheduled) : scheduled;
      return { url: undecided ? null : url, writes: [{ ...changed, state: 'open', page, nextCheckAtMs }, answered] };
    }
  }
  const refused: Checkout = { ...changed, state: 'closed', closedReason: 'not_opened', nextCheckAtMs: null };
  const writes: PaymentsRecord[] = undecided ? [answered] : [refused, answered, closeEffect(refused, nowMs)];
  if (answer.ok) {
    const detail = `the page asks for ${answer.value.amountMinor} ${answer.value.currency}, not ${checkout.order.amountMinor} ${checkout.order.currency}`;
    writes.push(alertEffect(`page:${checkout.id}`, { ...orderIds(checkout.order), reason: 'wrong_page', checkoutId: checkout.id, paymentId: null, detail }, nowMs));
  }
  return { url: null, writes };
}

/**
 * An attempt with its answer. Anything but a definite answer is `unknown`. `value` holds the
 * provider's ids of what was created.
 */
export function recordAnswer(attempt: ProviderAttempt, answer: MutationResult<Record<string, string>>, nowMs: number): ProviderAttempt {
  const answered = { ...attempt, version: attempt.version + 1, answeredAtMs: nowMs };
  if (answer.ok) return { ...answered, state: 'succeeded', providerIds: answer.value, error: null };
  const { kind, message, evidence } = answer.error;
  return { ...answered, state: kind === 'unknown_outcome' ? 'unknown' : 'failed', providerIds: { ...evidence }, error: { kind, message: message.slice(0, 1000) } };
}

export type CancelDecision =
  | { status: 'canceled'; checkout: Checkout; writes: PaymentsRecord[] }
  /** It was already over without a payment. */
  | { status: 'already_closed' }
  | { status: 'refused'; reason: 'already_paid' | 'not_settled' };

/**
 * Cancel an order that is not paid. Look the checkout up and settle it first, so a payment already
 * made is found. The page may stay payable until it expires: a payment found later is held for
 * a refund, never fulfilled. A buyer who merely came back through the cancel link canceled nothing.
 */
export function cancelCheckout(checkout: Checkout, nowMs: number): CancelDecision {
  if (checkout.state === 'paid') return { status: 'refused', reason: 'already_paid' };
  if (hasUndecidedPayment(checkout) || checkout.payments.some((seen) => seen.decision !== null)) return { status: 'refused', reason: 'not_settled' };
  if (checkout.state === 'closed') return { status: 'already_closed' };
  const canceled: Checkout = { ...checkout, version: checkout.version + 1, state: 'closed', closedReason: 'canceled', updatedAtMs: nowMs };
  return { status: 'canceled', checkout: canceled, writes: [canceled, closeEffect(canceled, nowMs)] };
}

/** JSON with sorted keys: a database may return an object's keys in another order. */
export function canonical(value: Json | Order | Plan): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v
  );
}

function checkInput({ app, account, order, validForMs, nowMs }: OpenCheckoutInput): void {
  const problems = [
    !/^[a-z0-9]{1,10}$/.test(app) && 'app is 1 to 10 of a-z 0-9',
    ![account.provider, account.merchantAccount].every((part) => /^[^:/\s]{1,100}$/.test(part)) && 'an account part is empty or has ":", "/" or a space',
    !/^[A-Za-z0-9_-]{1,64}$/.test(order.id) && 'order.id is 1 to 64 of A-Z a-z 0-9 _ -',
    !(Number.isSafeInteger(order.amountMinor) && order.amountMinor > 0) && 'order.amountMinor is a positive integer',
    !/^[A-Z]{3}$/.test(order.currency) && 'order.currency is an ISO 4217 code',
    !['grant', 'hold'].includes(order.latePayment) && 'order.latePayment is "grant" or "hold"',
    !(Number.isSafeInteger(validForMs) && validForMs > 0 && Number.isSafeInteger(nowMs)) && 'times are whole milliseconds',
  ].filter((problem) => problem !== false);
  if (problems.length > 0) throw new TypeError(`openCheckout: ${problems.join('; ')}`);
}
