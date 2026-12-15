/**
 * SUMIT as a `@nehorai/payments/core` CheckoutProvider over {@link SumitBilling}.
 *
 * Keeps the core's contract strictly: `openPage` checks lines and currency before calling SUMIT
 * and never reports an expiry earlier than SUMIT's real one; `observe` lists over a window with
 * a day's margin on each side (SUMIT's time zone is unverified) and is never laxer than
 * `checkoutOutcome` on completeness or payment status. Neither method throws.
 */
import { providerError, providerOk, type MutationResult } from '@nehorai/payments';
import type {
  Checkout,
  CheckoutObservation,
  CheckoutProvider,
  OpenedPage,
  ProviderPayment,
  Shown,
} from '@nehorai/payments/core';
import type { SumitBilling } from './billing.js';
import { factProblem, judgedStatus, paymentContradiction } from './payment.js';
import { snapshot } from './plain.js';
import { CURRENCY_CODE, datedWithin } from './read.js';
import type {
  CheckoutPayments,
  ListWindow,
  SumitBillingCustomer,
  SumitBillingPayment,
  SumitCheckoutItem,
  SumitCurrency,
} from './types.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** swagger `Payments_BeginRedirect_Request.ExpirationHours`: whole hours from 1 to 240. */
const MIN_EXPIRATION_HOURS = 1;
const MAX_EXPIRATION_HOURS = 240;
const MAX_QUANTITY = 1_000_000;

/** What SUMIT shows on its hosted page and nothing the core's decision depends on. */
export interface SumitPage {
  customer: SumitBillingCustomer;
  items: SumitCheckoutItem[];
  /** Defaults to the order's currency; when given, must match it. */
  currency?: SumitCurrency;
  redirectUrl: string;
  cancelUrl?: string;
  /** True for a subscription's first payment; defaults to false (one-time purchase). */
  saveCard?: boolean;
  documentDescription?: string;
}

export interface SumitCheckoutProviderOptions {
  /** Maximum pages `observe` reads per lookup (defaults to SumitBilling's 20). */
  maxPages?: number;
  /** Clock in epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

/** A real Date's own time (never an overridden getTime), or null. */
function timeOf(d: unknown): number | null {
  try {
    const t = Date.prototype.getTime.call(d);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** One entry per payment id, the first version (differing versions are marked unsure first). */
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

function toProviderPayment(p: SumitBillingPayment): ProviderPayment {
  return {
    paymentId: p.paymentId,
    amountMinor: p.amount.amountMinor,
    currency: p.amount.currency,
    date: p.date,
    customerId: p.customerId,
    paymentMethodId: p.paymentMethod?.id ?? null,
    documentId: p.documentId,
  };
}

function describeError(e: unknown): string {
  try {
    if (e instanceof Error && typeof e.message === 'string' && e.message !== '') return e.message;
    if (typeof e === 'string' && e !== '') return e;
    return Object.prototype.toString.call(e);
  } catch {
    return 'unexpected error';
  }
}

function safeNow(clock: () => number): number {
  try {
    const t = clock();
    if (Number.isSafeInteger(t)) return t;
  } catch {
    // Fall back to wall clock so `observe` / `openPage` never throw.
  }
  return Date.now();
}

/**
 * Maps a `SumitBilling` listing to a core {@link CheckoutObservation}.
 *
 * Follows `checkoutOutcome` strictly so the core is never laxer than it:
 * - `complete` is true only when the listing is complete, every row could be read (`unreadable === 0`),
 *   nothing without our reference may be ours (`unattributed.length === 0`), attempts name at most
 *   one customer, and every attempt has a definite status;
 * - an attempt is `succeeded` or `declined` only when its SUMIT status is definite after
 *   `payments/get`, it belongs to no standing order, is dated inside the window, and no differing
 *   version, unreadable row or unread page may contradict it; anything else is `unsure`.
 */
export function listingToObservation(given: CheckoutPayments, readAtMs?: number): CheckoutObservation {
  const listing = snapshot(given);
  const listedFromMs = listing ? timeOf(listing.listedFrom) : null;
  const atMs = readAtMs ?? listedFromMs;
  const safeAtMs = atMs !== null && Number.isSafeInteger(atMs) ? atMs : Date.now();
  if (listing === null || !Array.isArray(listing.attempts) || !Array.isArray(listing.unattributed)) {
    return { status: 'unreadable', readAtMs: safeAtMs };
  }
  const from = timeOf(listing.window?.from);
  const to = timeOf(listing.window?.to);
  if (from === null || to === null || listedFromMs === null) {
    return { status: 'unreadable', readAtMs: safeAtMs };
  }
  const facts = [...listing.attempts, ...listing.unattributed];
  if (facts.some((p) => factProblem(p) !== undefined)) {
    return { status: 'unreadable', readAtMs: safeAtMs };
  }
  const { unreadableIds } = listing;
  if (!Array.isArray(unreadableIds) || !unreadableIds.every((id) => typeof id === 'string')) {
    return { status: 'unreadable', readAtMs: safeAtMs };
  }
  const unreadable = typeof listing.unreadable === 'number' ? listing.unreadable : Number.NaN;
  const idless = !(unreadable >= unreadableIds.length);
  // Unread pages or unreadable rows without a foreign id may be versions of any payment read.
  const unseen = listing.complete !== true;
  const differ = differingIds(facts);
  const shadowed = (id: string) => unreadableIds.includes(id) || unreadable > unreadableIds.length || idless || unseen;
  for (const p of facts) if (shadowed(p.paymentId)) differ.add(p.paymentId);

  const customers = new Set(listing.attempts.map((p) => p.customerId));
  const uniqueAttempts = byId(listing.attempts);
  // Deduplicating by id must never hide a second customer name from the core.
  const hiddenCustomer = new Set(uniqueAttempts.map((p) => p.customerId)).size !== customers.size;

  const payments = uniqueAttempts.map((p) => {
    const status = judgedStatus(p);
    const uncertain =
      hiddenCustomer ||
      differ.has(p.paymentId) ||
      paymentContradiction(p) !== undefined ||
      status === 'unknown' ||
      p.recurringItemIds.length > 0 ||
      !datedWithin(p.date, from, to);
    const shown: Shown = uncertain ? 'unsure' : status === 'succeeded' ? 'succeeded' : 'declined';
    return { payment: toProviderPayment(p), shown };
  });

  const complete =
    listing.complete === true &&
    unreadable === 0 &&
    unreadableIds.length === 0 &&
    listing.unattributed.length === 0 &&
    customers.size <= 1 &&
    payments.every(({ shown }) => shown !== 'unsure');

  return { status: 'read', readAtMs: safeAtMs, complete, payments };
}

/**
 * Wraps a {@link SumitBilling} client as a `@nehorai/payments/core` {@link CheckoutProvider}.
 */
export function createSumitCheckoutProvider(
  billing: SumitBilling,
  options: SumitCheckoutProviderOptions = {}
): CheckoutProvider<SumitPage> {
  const clock = options.now ?? Date.now;
  const customClock = options.now !== undefined;
  const { maxPages } = options;

  return {
    async openPage(checkout: Checkout, page: SumitPage): Promise<MutationResult<OpenedPage>> {
      try {
        if (!checkout || typeof checkout !== 'object' || !checkout.order || !checkout.page) {
          return providerError('invalid_request', 'checkout is required');
        }
        if (!page || typeof page !== 'object') {
          return providerError('invalid_request', 'page is required');
        }
        const { order } = checkout;
        if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0) {
          return providerError('invalid_request', 'order.amountMinor must be a positive integer');
        }
        if (typeof order.currency !== 'string' || !CURRENCY_CODE.has(order.currency as SumitCurrency)) {
          return providerError('invalid_request', `order currency ${String(order.currency)} is not supported by SUMIT`);
        }
        const currency = order.currency as SumitCurrency;
        if (page.currency !== undefined && page.currency !== currency) {
          return providerError('invalid_request', `page currency ${String(page.currency)} does not match order currency ${currency}`);
        }
        // Snapshot items once before summing and sending so a getter or Proxy cannot change the total.
        const items = Array.isArray(page.items) ? snapshot(page.items) : null;
        if (!Array.isArray(items) || items.length === 0) {
          return providerError('invalid_request', 'page.items must be a non-empty plain list of lines');
        }
        let total = 0;
        for (const raw of items) {
          if (!raw || typeof raw !== 'object') return providerError('invalid_request', 'each item needs a name and a price');
          const { unitAmountMinor, quantity = 1 } = raw as SumitCheckoutItem;
          if (!Number.isSafeInteger(unitAmountMinor) || unitAmountMinor <= 0) {
            return providerError('invalid_request', 'item.unitAmountMinor must be a positive integer');
          }
          if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
            return providerError('invalid_request', `item.quantity must be 1 to ${MAX_QUANTITY}`);
          }
          const lineTotal = unitAmountMinor * quantity;
          if (!Number.isSafeInteger(lineTotal) || !Number.isSafeInteger(total + lineTotal)) {
            return providerError('invalid_request', 'page total exceeds safe integer range');
          }
          total += lineTotal;
        }
        if (total !== order.amountMinor) {
          return providerError('invalid_request', `page lines total ${total} minor units, not order amount ${order.amountMinor}`);
        }

        const { openedAtMs, expiresAtMs } = checkout.page;
        if (!Number.isSafeInteger(openedAtMs) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= openedAtMs) {
          return providerError('invalid_request', 'checkout page validity must be positive whole milliseconds');
        }
        // SUMIT accepts whole hours 1..240. Rounding up keeps the page payable at least as long as
        // requested (up to SUMIT's 240h cap), and we report the answer-based expiry so the core
        // never believes the page expired earlier than SUMIT's real expiry.
        const expirationHours = Math.min(MAX_EXPIRATION_HOURS, Math.max(MIN_EXPIRATION_HOURS, Math.ceil((expiresAtMs - openedAtMs) / HOUR_MS)));
        const saveCard = page.saveCard === undefined ? false : page.saveCard;

        const r = await billing.beginCheckout({
          reference: checkout.reference,
          customer: page.customer,
          items,
          currency,
          redirectUrl: page.redirectUrl,
          ...(page.cancelUrl !== undefined ? { cancelUrl: page.cancelUrl } : {}),
          expirationHours,
          saveCard,
          ...(page.documentDescription !== undefined ? { documentDescription: page.documentDescription } : {}),
        });
        if (!r.ok) {
          // beginCheckout is typed as a ReadResult; `unavailable` has no place on a mutation and
          // means the outcome of opening the page is unknown. Every other error passes unchanged.
          const { kind } = r.error;
          if (kind === 'unavailable') {
            return providerError('unknown_outcome', r.error.message, {
              providerCode: r.error.providerCode,
              httpStatus: r.error.httpStatus,
              evidence: r.error.evidence,
            });
          }
          return { ok: false, error: { ...r.error, kind } };
        }
        const realExpiresAtMs = customClock ? safeNow(clock) + expirationHours * HOUR_MS : timeOf(r.value.expiresBy);
        if (realExpiresAtMs === null || !Number.isSafeInteger(realExpiresAtMs)) {
          return providerError('unknown_outcome', 'SUMIT beginCheckout returned an invalid expiry');
        }
        return providerOk({
          url: r.value.redirectUrl,
          amountMinor: r.value.amount.amountMinor,
          currency: r.value.amount.currency,
          expiresAtMs: realExpiresAtMs,
        });
      } catch (e) {
        return providerError('unknown_outcome', `SUMIT openPage failed: ${describeError(e)}`);
      }
    },

    async observe(checkout: Checkout): Promise<CheckoutObservation> {
      const readAtMs = safeNow(clock);
      try {
        if (!checkout || typeof checkout !== 'object' || !checkout.page || !Number.isSafeInteger(checkout.page.openedAtMs)) {
          return { status: 'unreadable', readAtMs };
        }
        const from = new Date(checkout.page.openedAtMs - DAY_MS);
        const to = new Date(readAtMs + DAY_MS);
        const window: ListWindow = maxPages !== undefined ? { from, to, maxPages } : { from, to };
        const r = await billing.findPaymentsByReference(checkout.reference, window);
        if (!r.ok) return { status: 'unreadable', readAtMs };
        return listingToObservation(r.value, readAtMs);
      } catch {
        return { status: 'unreadable', readAtMs };
      }
    },
  };
}
