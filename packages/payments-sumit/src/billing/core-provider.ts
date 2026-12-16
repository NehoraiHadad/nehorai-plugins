import { providerError, providerOk, type MutationResult } from '@nehorai/payments';
import type { CheckoutObservation, CheckoutProvider, OpenedPage, ProviderPayment, SeenPayment, Shown } from '@nehorai/payments/core';
import type { SumitBilling } from './billing.js';
import { judgeListing } from './checkout.js';
import { snapshot } from './plain.js';
import type { BeginCheckoutParams, CheckoutPayments, SumitBillingPayment, SumitCurrency, SumitMoney } from './types.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface SumitPage extends Omit<BeginCheckoutParams, 'reference' | 'expirationHours' | 'currency' | 'saveCard'> {
  /** Defaults to the order's currency. */
  currency?: SumitCurrency;
  saveCard?: boolean;
}

export interface SumitCheckoutProviderOptions {
  /** Maximum pages `observe` reads per lookup (defaults to SumitBilling's 20). */
  maxPages?: number;
  /** Clock in epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

export function toProviderPayment(p: SumitBillingPayment): ProviderPayment {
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

/**
 * `seen`: what earlier listings showed as payments of this checkout. One still undecided that this
 * listing shows as not ours contradicts itself: it is reported unsure, so that the core does not
 * decide on what it saw before.
 */
export function listingToObservation(given: CheckoutPayments, expected: SumitMoney, readAtMs?: number, seen: readonly SeenPayment[] = []): CheckoutObservation {
  const result = judgeListing(given, expected);
  const at = readAtMs ?? result.listedFrom ?? Date.now();
  if (result.status === 'unknown' && !result.attempts.length) return { status: 'unreadable', readAtMs: at };
  const payments = result.attempts.map(({ payment, status }) => {
    const shown: Shown = status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'declined' : 'unsure';
    return { payment: toProviderPayment(payment), shown };
  });
  const listedAsOurs = new Set(payments.map(({ payment }) => payment.paymentId));
  const listedOtherwise = new Set(result.status === 'judged' ? result.otherIds : []);
  for (const { payment, decision } of seen) {
    const id = payment.paymentId;
    if (decision === null && !listedAsOurs.has(id) && listedOtherwise.has(id)) payments.push({ payment, shown: 'unsure' });
  }
  return { status: 'read', readAtMs: at, complete: result.complete && payments.every(({ shown }) => shown !== 'unsure'), payments };
}

export function createSumitCheckoutProvider(
  billing: SumitBilling,
  { now = Date.now, maxPages }: SumitCheckoutProviderOptions = {}
): CheckoutProvider<SumitPage> {
  return {
    async openPage(checkout, page): Promise<MutationResult<OpenedPage>> {
      try {
        // Sum and send the same lines even if the caller supplied getters.
        const input = snapshot(page);
        if (!input || !Array.isArray(input.items)) return providerError('invalid_request', 'Missing page items');
        const { currency = checkout.order.currency as SumitCurrency, saveCard = false, ...details } = input;
        if (currency !== checkout.order.currency) return providerError('invalid_request', 'Page currency differs from order');
        const total = details.items.reduce((sum, item) => sum + item?.unitAmountMinor * (item?.quantity ?? 1), 0);
        if (total !== checkout.order.amountMinor) return providerError('invalid_request', 'Page total differs from order');

        const { openedAtMs, expiresAtMs } = checkout.page;
        const expirationHours = Math.min(240, Math.max(1, Math.ceil((expiresAtMs - openedAtMs) / HOUR_MS)));
        const result = await billing.beginCheckout({ ...details, reference: checkout.reference, currency, saveCard, expirationHours });
        if (!result.ok) {
          const { kind, message } = result.error;
          return kind === 'unavailable'
            ? providerError('unknown_outcome', message, result.error)
            : { ok: false, error: { ...result.error, kind } };
        }
        const { redirectUrl, amount, expiresBy } = result.value;
        return providerOk({ url: redirectUrl, ...amount, expiresAtMs: expiresBy.getTime() });
      } catch {
        return providerError('unknown_outcome', 'SUMIT failed to open the checkout page');
      }
    },

    async observe(checkout) {
      let readAtMs = Date.now();
      try {
        const start = now();
        if (Number.isSafeInteger(start)) readAtMs = start;
        // Before the read: the caller's checkout may change while it runs.
        const total = { amountMinor: checkout.order.amountMinor, currency: checkout.order.currency as SumitCurrency };
        const seen = [...checkout.payments];
        // A day's margin on both sides because SUMIT's time zone is unverified.
        const result = await billing.findPaymentsByReference(checkout.reference, {
          from: new Date(checkout.page.openedAtMs - DAY_MS),
          to: new Date(readAtMs + DAY_MS),
          maxPages,
        });
        if (result.ok) return listingToObservation(result.value, total, readAtMs, seen);
      } catch {
        // A failed read proves nothing about payments.
      }
      return { status: 'unreadable', readAtMs };
    },
  };
}
