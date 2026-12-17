# SUMIT payments

## Checkout monitoring

Run `runDue` every five minutes. Checkouts are due 5, 15 and 30 minutes,
2 and 6 hours, then 1, 3 and 7 days from opening through actual expiry
(inclusive). SUMIT rounds validity up to whole hours (1 to 240). Unpaid
pages are checked again 15 and 60 minutes after expiry. Paid and closed
pages are watched 1, 3 and 7 days after expiry. Keep calling
`settleReference` on return.

Each batch of due checkouts for a company shares one `payments/list`
sequence. Pages contain up to 1000 rows. The window starts one day before
the oldest opening and ends one day after the read starts. Each checkout
keeps its own window and reference. After `const judge = await provider.observe(checkouts)`,
call `await judge(checkout)` for each claimed checkout. Only then are its
listed approvals confirmed with `payments/get`. If the shared listing was
read but incomplete, each checkout with a later start gets its own listing
when claimed. A failed first page gets no such retry. A missing page cannot
prove nonpayment. Contradictory payments can go to manual review.

`createSumitCheckoutProvider` enables key maintenance for
`{ provider: 'sumit', merchantAccount: String(config.companyId) }`.
Use the same identity in `startCheckout`. A different account returns
`unreadable` without a lookup. Investigate `listing_incomplete` alerts
after changing companies. SUMIT deletes a key after 120 idle
days. After delivering queued effects, `runDue` records successful reads at
most daily or probes after 100 days without recorded success. It also
probes on the first idle run with no history. The read uses one `/billing/payments/list/`
page with identical start and end timestamps. To change the interval pass
`keepAliveAfterMs` to `createPayments` (`false` disables it).
Deliver `provider_rejected` alerts to an operator. A refused page and a
refused maintenance read share one alert per company per Israel day.
Page refusal alerts are queued separately after the checkout commit.
Check `detail` for permission, quota or credential issues. Two apps using
the same key in different databases each keep their own clock and alert.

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
the card and creates the order with the first payment's method. Grant access through
the subscription handlers. Make them idempotent using the supplied effect keys.

To replace a card, authenticate the subscriber and look up their SUMIT customer ID on the
server. Call `billing.getCustomerPageUrl(customerId)` and redirect that subscriber to
`result.value` on success. Anyone with the link can access the customer's data. Never log
the URL. SUMIT stores the active method on the customer, so replacing it affects **all**
their standing orders. The core records the method on each subscription at renewal.

To undo a user cancellation, call `payments.requestResume(subjectId, sequence)`
more than an hour before paid time ends. SUMIT cancellation is final. The worker
verifies it and schedules a replacement for the original renewal date without
charging now. It calls `billing.getActivePaymentMethodId(customerId)` before
creation because supplying an older id can reactivate that card for the customer.
Only the active id or an explicit null leaves the successful lookup.

Schedule `runDue({ deadlineMs, limit })` even when sales are disabled. It checks standing
orders and reconciles charges. A payment returned during a future-dated create leaves the
outcome uncertain. The core keeps the returned IDs, watches the order and checks payments
through the account scan. Never retry that create from the app.
