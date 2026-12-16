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
  const payments = result.attempts.map(({ payment, status }) => {
    const shown: Shown = status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'declined' : 'unsure';
    return { payment: toProviderPayment(payment), shown };
  });
  if (result.status === 'unknown') return { status: 'read', readAtMs: at, complete: false, payments };
  const { unread, elsewhereIds, unattributed } = result.listing;
  // An attempt that carries our reference and cannot be read whole is remembered too, so that a
  // later listing without it does not close the checkout as if it had never been there.
  const listed = new Set(payments.map(({ payment }) => payment.paymentId));
  for (const { ours, paymentId, amountMinor, currency, customerId, date } of unread) {
    if (ours !== 'maybe' || paymentId === null || listed.has(paymentId) || amountMinor === null || amountMinor < 0 || currency === null || customerId === null) continue;
    listed.add(paymentId);
    payments.push({ payment: { paymentId, amountMinor, currency, date, customerId, paymentMethodId: null, documentId: null }, shown: 'unsure' });
  }
  const others = [...elsewhereIds, ...unread.map((r) => r.paymentId), ...unattributed.map((p) => p.paymentId)];
  return {
    status: 'read',
    readAtMs: at,
    complete: result.complete,
    payments,
    listedElsewhere: others.includes(null) ? 'any' : others.filter((id) => id !== null && !listed.has(id)) as string[],
  };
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
        // A day's margin on both sides because SUMIT's time zone is unverified.
        const result = await billing.findPaymentsByReference(checkout.reference, {
          from: new Date(checkout.page.openedAtMs - DAY_MS),
          to: new Date(readAtMs + DAY_MS),
          maxPages,
        });
        if (result.ok) return listingToObservation(result.value, total, readAtMs);
      } catch {
        // A failed read proves nothing about payments.
      }
      return { status: 'unreadable', readAtMs };
    },
  };
}
