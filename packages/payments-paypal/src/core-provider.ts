import { createHash } from 'node:crypto';
import { providerError, providerOk } from '@nehorai/payments/types';
import type { CheckoutProvider, ProviderAccount } from '@nehorai/payments/core';
import { observeOrder, owns, readOrder } from './core-order.js';
import { webhook, type PaypalRuntime } from './core-webhook.js';
import type { PaypalProvider } from './paypal-provider.js';
import type { CoreWebhookParams } from './paypal-types.js';

export interface PaypalPage {
  returnUrl: string;
  cancelUrl: string;
  description?: string;
}

export function createPaypalCheckoutProvider(
  client: PaypalProvider,
  { merchantAccount, now = Date.now }: { merchantAccount: string; now?: () => number }
) {
  const account = Object.freeze({ provider: 'paypal', merchantAccount });
  const key = (operation: string, id: string) =>
    createHash('sha256')
      .update(JSON.stringify([account, operation, id]))
      .digest('hex')
      .slice(0, 36);

  const provider: CheckoutProvider<PaypalPage> & { account: ProviderAccount } = {
    account,
    capabilities: { manualOnly: true, webhookId: client.webhookId },
    async openPage(checkout, page) {
      if (!owns(account, checkout)) return providerError('invalid_request', 'Expected a credit pack for this account');
      const { amountMinor, currency, subjectId } = checkout.order;
      const result = await client.createPaymentIntent({
        amount: { amountMinor, currency },
        userId: subjectId,
        description: page.description,
        returnUrl: page.returnUrl,
        metadata: { orderId: checkout.reference, cancelUrl: page.cancelUrl },
        idempotencyKey: key('create', checkout.reference),
      });
      if (!result.success || !result.providerIntentId || !result.redirectUrl)
        return providerError('unknown_outcome', result.error ?? 'Missing PayPal order or approval link');
      return providerOk({
        url: result.redirectUrl,
        providerOrderId: result.providerIntentId,
        amountMinor,
        currency,
        expiresAtMs: checkout.page.expiresAtMs,
      });
    },
    async prepareCapture(checkout) {
      const { order, evidence } = await readOrder(client, account, checkout);
      const id = checkout.page.providerOrderId;
      if (evidence || !id || order?.status !== 'APPROVED' || order.captures.length) return { evidence };
      return {
        capture: async () => {
          const result = await client.capture({
            providerIntentId: id,
            authorizationCode: id,
            idempotencyKey: key('capture', id),
          });
          if (!result.success || !result.providerTransactionId) {
            const status = result.httpStatus;
            const rejected = status !== undefined && status >= 400 && status < 500 && ![408, 409, 429].includes(status);
            return providerError(rejected ? 'rejected' : 'unknown_outcome', result.error ?? 'Missing PayPal capture');
          }
          return providerOk({ paymentId: result.providerTransactionId });
        },
      };
    },
    async observe() {
      return (checkout) => observeOrder(client, account, checkout, now());
    },
  };
  return {
    ...provider,
    account,
    handleWebhook: (runtime: PaypalRuntime, params: CoreWebhookParams) => webhook(client, account, runtime, params),
  };
}
