import { createHash } from 'node:crypto';
import { providerError, providerOk } from '@nehorai/payments/types';
import type { CheckoutProvider, ProviderAccount } from '@nehorai/payments/core';
import { paypalAgreements, type PaypalPlanPage, type PaypalSubscriptionsConfig } from './core-agreement.js';
import { observeOrder, owns, readOrder } from './core-order.js';
import { webhook, type PaypalRuntime } from './core-webhook.js';
import type { PaypalProvider } from './paypal-provider.js';
import type { CoreWebhookParams } from './paypal-types.js';

export type { PaypalCatalogStore, PaypalSubscriptionsConfig } from './core-agreement.js';

export interface PaypalPage extends PaypalPlanPage {
  description?: string;
}

export function createPaypalCheckoutProvider(
  client: PaypalProvider,
  { merchantAccount, now = Date.now, subscriptions }: { merchantAccount: string; now?: () => number; subscriptions?: PaypalSubscriptionsConfig }
) {
  const account = Object.freeze({ provider: 'paypal', merchantAccount });
  const agreements = subscriptions && paypalAgreements(client, account, subscriptions, now);
  const key = (operation: string, id: string) =>
    createHash('sha256')
      .update(JSON.stringify([account, operation, id]))
      .digest('hex')
      .slice(0, 36);

  const provider: CheckoutProvider<PaypalPage> & { account: ProviderAccount } = {
    account,
    capabilities: { manualOnly: true, webhookId: client.webhookId },
    async openPage(checkout, page) {
      if (checkout.order.kind === 'subscription_first')
        return agreements ? agreements.openPage(checkout, page) : providerError('invalid_request', 'PayPal subscriptions are not configured');
      if (!owns(account, checkout)) return providerError('invalid_request', 'Expected a one-time order of this account');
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
    /** For `subscriptions.providers`, as the provider of an `agreement` source. */
    agreements,
    handleWebhook: (runtime: PaypalRuntime, params: CoreWebhookParams) => webhook(client, account, runtime, params),
  };
}
