# SUMIT payments

## Monthly subscriptions

Use both providers on the server with the same SUMIT company and storage.

```ts
import {
  createPayments, type EffectHandlers, type SubscriptionHandlers,
  type SubscriptionPolicy, type SubscriptionStorage,
} from '@nehorai/payments/core';
import {
  SumitBilling, createSumitCheckoutProvider, createSumitSubscriptionProvider,
  type SumitBillingConfig,
} from '@nehorai/payments-sumit';

export function payments(
  config: SumitBillingConfig,
  storage: SubscriptionStorage,
  handlers: EffectHandlers,
  subscriptionHandlers: SubscriptionHandlers,
  policy: SubscriptionPolicy,
  salesEnabled: boolean,
) {
  const billing = new SumitBilling({ ...config, timeoutMs: policy.requestTimeoutMs });
  return createPayments({
    app: 'reader',
    storage,
    handlers,
    provider: createSumitCheckoutProvider(billing),
    subscriptionHandlers,
    subscriptions: {
      account: { provider: 'sumit', merchantAccount: String(config.companyId) },
      provider: createSumitSubscriptionProvider(billing),
      policy,
      salesEnabled,
    },
  });
}
```

Keep the API key in server configuration. Set `maxRunMs` to the worker's hard run limit.
Call `subscribe` with a monthly plan priced in minor units. The core asks checkout to save
the card and pins the order to the method used for the first payment. Grant access through
the subscription handlers. Make them idempotent using the supplied effect keys.

Schedule `runDue({ deadlineMs, limit })` even when sales are disabled. It checks standing
orders and reconciles charges. A payment returned during a future-dated create leaves the
outcome uncertain. The core keeps the returned IDs, watches the order and checks payments
through the account scan. Never retry that create from the app.
