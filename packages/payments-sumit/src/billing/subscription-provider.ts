import { providerError, providerOk, type MutationErrorKind, type ProviderError } from '@nehorai/payments';
import type { RenewalRow, SubscriptionProvider } from '@nehorai/payments/core';
import type { SumitBilling } from './billing.js';
import { toProviderPayment } from './core-provider.js';
import { renewalOutcome } from './renewal.js';
import type { SumitBillingPayment, SumitCurrency } from './types.js';

function mutationError(error: ProviderError<MutationErrorKind>) {
  const { kind, message } = error;
  // Neither an immediate decline nor a missing resource proves what happened to a future order.
  return providerError(kind === 'rejected' || kind === 'not_found' ? 'unknown_outcome' : kind, message, error);
}

/** Card details are never stored: the method's own id already identifies the card. */
function withCard(p: SumitBillingPayment, card: SumitBillingPayment['paymentMethod']): SumitBillingPayment {
  const { lastDigits = null, expirationMonth = null, expirationYear = null } = card ?? {};
  return { ...p, paymentMethod: p.paymentMethod && { ...p.paymentMethod, lastDigits, expirationMonth, expirationYear } };
}

function listed(p: SumitBillingPayment): RenewalRow {
  // Keep the normalized row, including the reference and method id compared by renewalOutcome.
  // A string also preserves field order when the storage uses JSONB.
  return {
    payment: { ...toProviderPayment(p), listingEvidence: JSON.stringify(withCard(p, null)) },
    shown: p.status === 'failed' ? 'declined' : p.status === 'succeeded' ? 'succeeded' : 'unsure',
    recurringItemIds: p.recurringItemIds,
    reference: p.reference,
  };
}

export function createSumitSubscriptionProvider(billing: SumitBilling): SubscriptionProvider {
  return {
    async createOrder(terms, item) {
      try {
        const { reference, customerId, paymentMethodId, dateStart, quantity, amountMinor, currency } = terms;
        if (quantity !== 1 || !dateStart) return providerError('invalid_request', 'Expected one item and a future start date');
        const id = item.id;
        if (id !== undefined && (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))))
          return providerError('invalid_request', 'Invalid SUMIT item id');
        const result = await billing.subscribeOnSavedMethod({
          reference,
          customerId,
          paymentMethodId,
          dateStart,
          amount: { amountMinor, currency: currency as SumitCurrency },
          item: { name: item.name, ...(id === undefined ? {} : { id: Number(id) }) },
        });
        // Billing reports an unexpected immediate payment as unknown_outcome with its ids.
        if (!result.ok) return mutationError(result.error);
        return providerOk({ recurringItemId: result.value.recurringItemId });
      } catch {
        return providerError('unknown_outcome', 'SUMIT order creation failed');
      }
    },

    async cancelOrder(recurringItemId, customerId) {
      try {
        const result = await billing.cancelRecurring({ recurringItemId, customerId });
        return result.ok ? providerOk({}) : mutationError(result.error);
      } catch {
        return providerError('unknown_outcome', 'SUMIT cancellation failed');
      }
    },

    async activePaymentMethod(customerId) {
      try {
        return await billing.getActivePaymentMethodId(customerId);
      } catch {
        return providerError('unavailable', 'SUMIT active payment method lookup failed');
      }
    },

    async listOrders(customerId) {
      try {
        const result = await billing.listRecurringForCustomer({ id: customerId });
        if (!result.ok) return result;
        if (result.value.unreadable) return providerError('unavailable', 'Incomplete SUMIT standing order list');
        return providerOk(
          result.value.items.map(({ recurringItemId, unitAmountMinor, providerStatus, canceledBy, description, status, quantity, currency, dateStart }) => ({
            id: recurringItemId,
            description,
            status,
            providerStatus: providerStatus === null ? null : Number(providerStatus),
            ...(canceledBy ? { canceledBy } : {}),
            amountMinor: unitAmountMinor,
            quantity,
            currency,
            dateStart,
          }))
        );
      } catch {
        return providerError('unavailable', 'SUMIT order lookup failed');
      }
    },

    async listPayments(fromMs, throughMs) {
      try {
        const result = await billing.listPayments({ from: new Date(fromMs), to: new Date(throughMs) });
        if (!result.ok) return result;
        const { payments, complete, unreadable, unreadableIds, partial = [] } = result.value;
        const items = [...payments.map(listed), ...partial];
        // The core stores one observation per id. Never approve one version of a repeated row in isolation.
        const seen = new Set<string>();
        const repeated = new Set(unreadableIds);
        for (const { payment } of items) {
          if (seen.has(payment.paymentId)) repeated.add(payment.paymentId);
          seen.add(payment.paymentId);
        }
        for (const row of items) {
          if (repeated.has(row.payment.paymentId)) {
            row.shown = 'unsure';
            delete row.payment.listingEvidence;
          }
        }
        return providerOk({ items, complete: complete && unreadable === 0 });
      } catch {
        return providerError('unavailable', 'SUMIT payment listing failed');
      }
    },

    async getPayment(pending) {
      try {
        const { paymentId, listingEvidence } = pending.seen.payment;
        if (!listingEvidence) return providerError('unavailable', 'Missing SUMIT listing evidence');
        const result = await billing.getPayment(paymentId);
        if (!result.ok) return result;
        const row = withCard(JSON.parse(listingEvidence), result.value.paymentMethod);
        const outcome = renewalOutcome(row, result.value);
        const p = outcome.payment;
        return providerOk({
          payment: toProviderPayment(p),
          recurringItemIds: p.recurringItemIds,
          reference: p.reference,
          shown: outcome.status === 'unclear' ? 'contradictory' : outcome.status,
        });
      } catch {
        return providerError('unavailable', 'SUMIT payment lookup failed');
      }
    },
  };
}
