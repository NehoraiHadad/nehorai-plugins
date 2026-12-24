import { providerError, providerOk, type MutationResult } from '@nehorai/payments';
import type { Checkout, CheckoutObservation, CheckoutProvider, OpenedPage, ProviderPayment, Shown } from '@nehorai/payments/core';
import type { SumitBilling } from './billing.js';
import { judgeListing } from './checkout.js';
import { snapshot } from './plain.js';
import type { BeginCheckoutParams, CheckoutPayments, SumitBillingPayment, SumitCurrency, SumitMoney } from './types.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface SumitPage extends Omit<BeginCheckoutParams, 'reference' | 'expirationHours' | 'currency' | 'saveCard'> {
  /** Defaults to the order's currency. */
  currency?: SumitCurrency;
  /** A subscription's first page always saves the card: the standing order charges it. */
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
    ...(result.status === 'judged' && !result.listing.complete && result.listing.truncated !== false && { truncated: true }),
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
  const account = Object.freeze({ provider: 'sumit', merchantAccount: String(billing.companyId) });
  const owns = (c: Checkout) => c.account.provider === account.provider && c.account.merchantAccount === account.merchantAccount;
  const from = (c: Checkout) => c.page.openedAtMs - DAY_MS;
  const window = (start: number, at: number) => ({ from: new Date(start), to: new Date(at + DAY_MS), maxPages });
  return {
    account,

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
        // A page opened for another company could never be confirmed here.
        if (!owns(checkout)) return providerError('invalid_request', 'The checkout belongs to another SUMIT company');
        // Sum and send the same lines even if the caller supplied getters.
        const input = snapshot(page);
        if (!input || !Array.isArray(input.items)) return providerError('invalid_request', 'Missing page items');
        const { currency = checkout.order.currency as SumitCurrency, saveCard: asked = false, ...details } = input;
        const saveCard = asked || checkout.order.kind === 'subscription_first';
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
      let readAtMs = Date.now();
      const failed = async (): Promise<CheckoutObservation> => ({ status: 'unreadable', readAtMs });
      try {
        const start = now();
        if (Number.isSafeInteger(start)) readAtMs = start;
        if (!checkouts.length || !checkouts.every(owns)) return failed;
        const earliest = Math.min(...checkouts.map(from));
        const shared = await billing.listCheckouts(window(earliest, readAtMs));
        if (!shared.ok) return failed;

        return async checkout => {
          if (!owns(checkout)) return failed();
          let at = readAtMs;
          try {
            const lower = from(checkout);
            let result = await shared.value.find(checkout.reference, lower);
            // Only a shorter window can escape a truncated or contradictory listing.
            if (result.ok && !shared.value.complete && lower > earliest) {
              const ownAt = now();
              const own = await billing.findPaymentsByReference(checkout.reference, window(lower, ownAt));
              // A payment already seen must not vanish: without it, the shared evidence stands.
              const { attempts } = result.value;
              if (own.ok && attempts.every(a => own.value.attempts.some(b => b.paymentId === a.paymentId))) {
                result = own;
                at = ownAt;
              }
            }
            if (result.ok) {
              const { amountMinor, currency } = checkout.order;
              return listingToObservation(result.value, { amountMinor, currency: currency as SumitCurrency }, at);
            }
          } catch {
            // A failed detail read cannot affect another checkout.
          }
          return { status: 'unreadable', readAtMs: at };
        };
      } catch {
        return failed;
      }
    },
  };
}
