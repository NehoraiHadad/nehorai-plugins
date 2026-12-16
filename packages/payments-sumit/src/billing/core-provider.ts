import { providerError, providerOk, type MutationResult } from '@nehorai/payments';
import type { CheckoutObservation, CheckoutProvider, OpenedPage, ProviderPayment, Shown } from '@nehorai/payments/core';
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

export function listingToObservation(given: CheckoutPayments, expected: SumitMoney, readAtMs?: number): CheckoutObservation {
  const result = judgeListing(given, expected);
  const at = readAtMs ?? result.listedFrom ?? Date.now();
  if (result.status === 'unknown' && !result.attempts.length) return { status: 'unreadable', readAtMs: at };
  return {
    status: 'read',
    readAtMs: at,
    complete: result.complete,
    payments: result.attempts.map(({ payment, status }) => {
      const shown: Shown = status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'declined' : 'unsure';
      return { payment: toProviderPayment(payment), shown };
    }),
  };
}

export function createSumitCheckoutProvider(
  billing: SumitBilling,
  { now = Date.now, maxPages }: SumitCheckoutProviderOptions = {}
): CheckoutProvider<SumitPage> {
  return {
    account: { provider: 'sumit', merchantAccount: String(billing.companyId) },

    async keepAlive() {
      try {
        // SUMIT fixes the page size. Ask for one instant and never follow HasNextPage.
        const instant = new Date(now());
        const result = await billing.listPayments({ from: instant, to: instant, maxPages: 1 });
        return result.ok ? providerOk(undefined) : result;
      } catch {
        return providerError('unavailable', 'SUMIT keep-alive failed');
      }
    },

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

    async observe(checkouts) {
      if (!checkouts.length) return [];
      let readAtMs = Date.now();
      const failed = (): CheckoutObservation => ({ status: 'unreadable', readAtMs });
      try {
        const start = now();
        if (Number.isSafeInteger(start)) readAtMs = start;
        const { account } = checkouts[0];
        if (checkouts.some(c => c.account.provider !== account.provider || c.account.merchantAccount !== account.merchantAccount)) {
          return checkouts.map(failed);
        }
        const queries = checkouts.map(({ reference, page }) => ({ reference, from: new Date(page.openedAtMs - DAY_MS) }));
        const results = await billing.findPaymentsByReferences(queries, new Date(readAtMs + DAY_MS), maxPages);
        return checkouts.map(({ order }, index) => {
          const result = results[index];
          if (!result?.ok) return failed();
          const { amountMinor, currency } = order;
          return listingToObservation(result.value, { amountMinor, currency: currency as SumitCurrency }, readAtMs);
        });
      } catch {
        return checkouts.map(failed);
      }
    },
  };
}
