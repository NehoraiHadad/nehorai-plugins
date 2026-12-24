# @nehorai/payments-paypal

## 0.5.1

### Patch Changes

- c8ce056: Rules and record ids that apps still wrote themselves now come from the packages.
  
  - `renewalStanding(subscriber, sub, nowMs, money)` says whether a renewal is `not_due`, `undecided` or `past_due`.
    `readRenewalMoney(storage)` reads the money it needs, `renewalOverdue(sub, nowMs)` says when to read it, and
    `RENEWAL_SETTLING_MS` is how long a paid renewal may take to be admitted.
  - `isProviderQuiet(reader, subjectId)`, `checkoutsOf(storage, orderId)`, `checkoutId`, `scanId` and `parsePaymentKey`.
  - `readPayment` takes any reader with `get`, a transaction's `GrantReader` included.
  - The core no longer adds SUMIT's `saveCard` to a subscription's page. `payments-sumit` saves the card itself for a
    `subscription_first` order. An app's own adapter that read `page.saveCard` must look at `checkout.order.kind`.
  - `payments-sumit` exports `SUMIT_REQUEST_TIMEOUT_MS`, its default request timeout.
  
  The adapters accept the new core version.
- Updated dependencies [c8ce056]
  - @nehorai/payments@0.16.0

## 0.5.0

### Minor Changes

- ffc6680: PayPal subscriptions on the payments core.
  
  `createPaypalCheckoutProvider` takes `subscriptions: { app, productName, brandName?, catalog }` and returns `agreements`,
  the provider of an `agreement` source. It creates the product and each monthly plan on demand, keeps their ids in the
  app's `catalog` store, and checks the plan at PayPal before every approval link. `page.plan` names what is sold.
  Subscription webhooks trigger an immediate read, and one that names an agreement we do not know yet stores it. Refunds, reversals and disputes of a subscription sale reach the owner's
  desk. Subscribe the webhook to `BILLING.SUBSCRIPTION.*` and `PAYMENT.SALE.*`. Credit packs are unchanged.
  
  Error messages no longer repeat PayPal's free text, which may hold what the buyer typed. `mapPaypalError` and every
  `error` string of `PaypalProvider` now name the operation, the HTTP status and PayPal's codes, for example
  `PayPal POST /v2/checkout/orders failed (HTTP 422, UNPROCESSABLE_ENTITY, CURRENCY_NOT_SUPPORTED)`. `errorCode` is
  PayPal's error name when it is a code, and the HTTP status otherwise. Code that searched these messages for PayPal's
  wording must use `errorCode`. `PaypalRuntime` has a new method, `observeAgreement`, which `createPayments` provides.

### Patch Changes

- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
  - @nehorai/payments@0.15.0

## 0.4.3

### Patch Changes

- Updated dependencies [2b05d76]
  - @nehorai/payments@0.14.0

## 0.4.2

### Patch Changes

- Updated dependencies [a8cdb01]
  - @nehorai/payments@0.13.0

## 0.4.1

### Patch Changes

- Updated dependencies [f3aebee]
  - @nehorai/payments@0.12.0

## 0.4.0

### Minor Changes

- c1562b6: Add account-routed PayPal credit pack capture, durable webhook and order evidence, and manual refund and chargeback controls. Apply Postgres migration 0004 before enabling this version. Custom storage implementations need the new event and read mark queries.

### Patch Changes

- Updated dependencies [c1562b6]
  - @nehorai/payments@0.11.0

## 0.3.6

### Patch Changes

- Updated dependencies [035300b]
  - @nehorai/payments@0.10.0

## 0.3.5

### Patch Changes

- 8dd8a0a: Update the payments peer range. Upgrade this adapter together with `@nehorai/payments` 0.9.
- Updated dependencies [8dd8a0a]
  - @nehorai/payments@0.9.0

## 0.3.4

### Patch Changes

- 588279b: Serialize delivery by paymentKey and store refusals per attempt. Allow fulfil to report blocked delivery, hold the payment and notify the app through close after final resolution.
- d578ea2: Require the frozen price for held deliveries and remove the amount override. Check the new result.ok on resolveHold, resolveOwed and admitHeld. Identify alerts, notify operators of new obligations and expose openHolds and openOwed on the runtime. Both return { rows, more }. Holds show whether payment was proven and obligations with missing payments have no actions. Subscription stores must implement subscribersWithOpenOwed. Use the updated Postgres migration 0003 and index existing Firestore subscribers with open obligations.
- 64b24fe: Track manual refunds, disputes and credit notes. Check result.ok on every refund operation. Replace refund notes on holds and owed entries with proof. Apply the third Postgres migration before upgrading any app. Update adapter peer ranges for the new core.
- Updated dependencies [588279b]
- Updated dependencies [d578ea2]
- Updated dependencies [64b24fe]
  - @nehorai/payments@0.8.0

## 0.3.3

### Patch Changes

- 6c25e47: Pass the standing order's customer ID to cancellation and retain provider evidence for renewal comparisons. Update the adapters' payments peer range.
- Updated dependencies [6c25e47]
  - @nehorai/payments@0.7.0

## 0.3.2

### Patch Changes

- b322977: Update the payments peer range for the new core contracts.
- Updated dependencies [b322977]
  - @nehorai/payments@0.6.0

## 0.3.1

### Patch Changes

- 0c9a706: New entry point `@nehorai/payments/core`: the contract of the shared payments core, for one-time payments. It holds the records (`Checkout`, `ProviderAttempt`, `PaymentFact` with its `Disposition` and `Hold`, `Effect`), the storage interface (`PaymentsStorage`, whose one write is an all-or-nothing `commit` checked by record version), the pure functions that open, settle and cancel a checkout (`openCheckout`, `recordPage`, `decideCheckout`, `cancelCheckout`) and run its effects, and `InMemoryPaymentsStorage` for tests. What a paid order gives is the app's own `fulfil` handler. Nothing runs on it yet: the settle runtime, the database storages and the Next.js adapter follow. Existing exports are unchanged; the adapters are released with it so their peer range accepts this core.
- Updated dependencies [d57589c]
- Updated dependencies [0c9a706]
  - @nehorai/payments@0.5.0

## 0.3.0

### Minor Changes

- 4ff6914: `@nehorai/payments` is now a **peer** dependency instead of a dependency, with the range `^` the core version released alongside this one (see the release notes of `@nehorai/payments`), so an app installs one copy of the core. Breaking: add `@nehorai/payments` to the app's own `dependencies`, and upgrade every `@nehorai/payments*` package together.

### Patch Changes

- c4654bd: Typed provider results, additive: `ProviderResult`, `ReadResult` / `MutationResult` (a read is never `not_sent` or `unknown_outcome`; a mutation is never merely `unavailable`), `ProviderError` with `kind`, `retryable`, `providerCode`, `httpStatus` and the `evidence` ids an uncertain outcome is reconciled from, `Listing` with `complete`, a three-valued `Lookup` (`found` / `proven_absent` / `unknown`) and `proven_absent` stamped with `listedFrom` (when its listing was read), `lookupPermitsCreate(lookup, capability, attemptEndedAt)`, which permits a create only from a well-formed `proven_absent` read at least the provider's documented visibility bound (`visibilityBoundSeconds`, null when none) after the attempt ended (rule N2), `ProviderPaymentStatus` and `RecurringStatus` with an explicit `unknown`, `recurringMayBill`, and per-operation capabilities. Existing APIs are unchanged. The adapters are released with it so their peer range accepts this core.
- 69118e4: `getSubscription` failures report `errorCode` as PayPal's error `name` only when it is a non-empty string; otherwise the HTTP status. A body like `{"name":123}` used to return a number typed as a string, and `{"name":""}` an empty code.
  
  Error messages likewise use only non-empty string fields of the PayPal error body (`message`, the first detail, `name`), and fall back to `PayPal request failed (HTTP <status>)`.
- Updated dependencies [c4654bd]
- Updated dependencies [4ff6914]
- Updated dependencies [a5414e6]
  - @nehorai/payments@0.4.0

## 0.2.2

- `getSubscription` failures now carry `errorCode` and `httpStatus`, so a caller
  can tell a subscription that does not exist (404) from a PayPal or network failure.

## 0.2.1

- Ship the `LICENSE` file (MIT) in the published package. No code changes —
  the built output is bit-identical to 0.2.0.

## 0.2.0

- Subscriptions: implement the optional `ISubscriptionProvider` seam
  (products, billing plans, create/cancel subscription, webhook events).

## 0.1.0

- Initial release: PayPal Orders v2 provider adapter for `@nehorai/payments`
  (create/capture/verify, webhook signature verification, real refunds).
