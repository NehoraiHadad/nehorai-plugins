# @nehorai/payments

## 0.16.0

### Minor Changes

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

## 0.15.1

### Patch Changes

- 7d309ab: A provider-billed subscription now loses its access when its whole payment is refunded while the app's grant has no
  recorded answer yet. The refund assumed that nothing had been granted, so the paid-until date the app had already
  written stayed. `periodPaid` is therefore also called for such a payment: an earlier grant is replayed and its period
  ends at once, and a new grant must be refused, as `canGrant` already answers.

## 0.15.0

### Minor Changes

- ffc6680: Subscriptions that the provider bills by itself (PayPal agreements), beside the standing orders we send.
  
  `subscriptions.providers` takes a list: at most one `standing_order` source and any number of `agreement`
  sources. `subscribe` takes an optional `account`; a subject still has one live or pending subscription in all.
  Each read of an agreement decides its sales in the order they were charged. Access advances only from delivered
  sales, a returned payment is never granted, and a cancellation counts only once a read shows it.
  When two closed pages were both paid in time, the first one found wins and the other is held for a refund.
  `observeAgreement(reference, account, agreementId)` is for webhooks: it stores the agreement if our own create answer
  has not named it, then reads it.
  A subscription stopped for non-payment goes on when a renewal charged before the stop is found before any
  cancellation was sent, for a standing order and an agreement alike.
  The single `{ provider, account, salesEnabled }` form is unchanged.
  
  `periodPaid` now receives `periodEndMs` and `admittedAtMs`, for every subscription.
- ffc6680: The core answers what apps used to work out for themselves.
  
  - `Settlement.state` says what a return page shows (`open`, `unreachable`, `confirming`, `held`, `paid`, `unpaid`) for
    every provider and kind of order. It replaces `Settlement.capturing`.
  - `confirmCapture` and `canGrant` answer for a payment of every provider, so a handler asks them before each new grant
    and names no provider. `returnReported(paymentKey, reader)` says whether the provider told of money going back.
  - `subscriberProblems(reader, subscriber, nowMs)` lists the orders and agreements a person must look at, and
    `isSubscriberProblem(alert)` says which alerts belong in that queue.
  - `periodDelivery(reader, paymentKey)`, which replaces `lastDeliveryId`, `canCancel(sub)`, `stillRenews(sub)`, `agreementUndecided(agreement, sinceMs)`,
    `agreementProblem(agreement)`, `stopCause(stop)`, `stoppedAtMs(stop)`, `refundRecordable(fact)` and
    `chargebackRecordable(fact, reversals)`.
  - `RecurringItem.canceledBy: 'customer'` is how an adapter says that the customer canceled at the provider. The stop is
    recorded as `customer_at_provider`. Stops stored as `customer_at_sumit` are still read.
  - A PayPal page may be opened for any kind of one-time order, not only `credit_pack`.
- ffc6680: A subscriber may hold subscriptions on several provider accounts.
  
  - `Subscription.account` names the account each new subscription is billed on. Older records have none: the
    subscriber's own account applies (`accountOf`). No backfill is needed.
  - `subscribersByCustomer(account, customerId)` matches the account and the customer of the same subscription. Before, it
    compared the account of the subscriber's first purchase, so a renewal on any other account was never found. Custom
    storage implementations must do the same (`hasCustomer`); the conformance suite checks it.
  - Postgres: apply `sql/0006_payments_subscription_accounts.sql` after 0002. Firestore needs no change of indexes or data.

## 0.14.0

### Minor Changes

- 2b05d76: A subscription is no longer ended for non-payment while a renewal is still being decided.
  
  After an outage longer than `endUnpaidAfterDays`, the worker checked subscribers before it decided the renewals
  the account scan had just found: it stopped the subscription as unpaid and cancelled the standing order at the
  provider although the customer had paid on time. The same happened when the payment list could not be read.
  Non-payment is now concluded only when a complete payment list covers the unpaid deadline and no renewal found
  for that subscription (naming its standing order) is still undecided; until then the subscriber is checked again.
  
  `SubscriptionStorage` gains `undecidedPending(account, customerId)`. Custom storage implementations must add it.
  Postgres: apply `sql/0005_payments_undecided_pending.sql` after 0004 and add `payments_core_undecided_pending` to the
  set-returning RPCs of the database client (README example). Firestore needs no new field or index.

## 0.13.0

### Minor Changes

- a8cdb01: Every runtime call now runs the effects it just committed before it returns, the way a checkout
  already ran its delivery. An owner-recorded refund or chargeback calls `refunds.reversed` at once,
  an unmatched PayPal webhook sends its owner alert at once, a hold resolved as fulfilled delivers at
  once, and a cancel, subscription change or daily check sends its close or alerts at once, instead of
  waiting for the next `runDue`. This only runs work a committed decision already created; it creates no
  new decisions. It is best effort: if a handler throws, the call still returns its committed result,
  the effect stays due and `runDue` retries it. An effect still runs at most once at a time (the claim
  lease), and a replayed call that commits nothing runs nothing. Keep running `runDue`: it remains the
  retry path. Handlers now also run inside these calls, so a slow handler makes the call slower.

## 0.12.0

### Minor Changes

- f3aebee: `Settlement` now has a required `capturing` field: true while a capture this checkout sent is still unanswered, so the return page can say "confirming" instead of "could not reach the provider".

## 0.11.0

### Minor Changes

- c1562b6: Add account-routed PayPal credit pack capture, durable webhook and order evidence, and manual refund and chargeback controls. Apply Postgres migration 0004 before enabling this version. Custom storage implementations need the new event and read mark queries.

## 0.10.1

### Patch Changes

- b2b9488: Recheck unexpected standing orders daily until the provider confirms they can no longer bill. Missing items keep their alerts open. Raise a new alert if an ended order can bill again, even without a resume request.

## 0.10.0

### Minor Changes

- 035300b: Allow subscribers to undo a user cancellation before paid access expires. SubscriptionProvider now requires activePaymentMethod. SUMIT reads the current method before scheduling the replacement on the original renewal date. Update the Firestore peer range for payments 0.10. Existing subscriber documents need no migration.

## 0.9.2

### Patch Changes

- 8feb7ac: Record the payment method of an admitted renewal on the subscription instead of raising `method_changed` on every renewal. Replacing a card is an ordinary act of the customer. The standing order keeps the terms it was created with. The `method_changed` alert reason is removed.

## 0.9.1

### Patch Changes

- 4ee158e: Keep ambiguous standing orders under review until terminal reads or a recorded operator decision. Track matching items during creation, reconcile late create responses with list reads, and allow documented resolution of missing bound orders. Preserve conflicting recurring item ids across renewal scan retries. Batch renewal scans within the Firestore transaction limit and checkpoint only after all rows are stored.

## 0.9.0

### Minor Changes

- 8dd8a0a: Implement `observe(checkouts: readonly Checkout[]): Promise<(checkout: Checkout) => Promise<CheckoutObservation>>`. Read the account listing once. Fetch details only when called for a checkout. The sweep checks its deadline, claims, judges and commits one checkout at a time. Single settlements pass one element. Stamp observations at listing start. Return `unreadable` on failure. Set `complete: false, truncated: true` only when a page is missing. Contradictions alone still go to manual review.
  
  Run `runDue` every five minutes and settle returns and webhooks immediately. Checks are due at 5, 15 and 30 minutes, 2 and 6 hours, then 1, 3 and 7 days through expiry inclusive. Only the sweep maintains key activity, after queued effects. Definitive page refusals queue a separate daily alert after closing.
  
  Replace `sweepEveryMs` with `afterOpenMs` and `lateWatchEveryMs` plus `lateWatchForMs` with `lateWatchMs` in custom checkout policies. Use ascending millisecond offsets. Pass custom policy to `recordPage` as its fifth argument. Handle `provider_rejected` alerts and add `providerActivity` to custom record stores. Upgrade payments adapters together. Providers implementing `keepAlive()` must supply `account`. The default idle interval is 100 days, configurable with `keepAliveAfterMs` or disabled with `false`.

## 0.8.0

### Minor Changes

- 588279b: Serialize delivery by paymentKey and store refusals per attempt. Allow fulfil to report blocked delivery, hold the payment and notify the app through close after final resolution.
- d578ea2: Require the frozen price for held deliveries and remove the amount override. Check the new result.ok on resolveHold, resolveOwed and admitHeld. Identify alerts, notify operators of new obligations and expose openHolds and openOwed on the runtime. Both return { rows, more }. Holds show whether payment was proven and obligations with missing payments have no actions. Subscription stores must implement subscribersWithOpenOwed. Use the updated Postgres migration 0003 and index existing Firestore subscribers with open obligations.
- 64b24fe: Track manual refunds, disputes and credit notes. Check result.ok on every refund operation. Replace refund notes on holds and owed entries with proof. Apply the third Postgres migration before upgrading any app. Update adapter peer ranges for the new core.

## 0.7.0

### Minor Changes

- 6c25e47: Pass the standing order's customer ID to cancellation and retain provider evidence for renewal comparisons. Update the adapters' payments peer range.

## 0.6.1

### Patch Changes

- a04e201: A renewal charged before the stop is admitted even when the subscription ended before we read the payment, unless a newer one was bought. An order found after the end is stopped from the end of the paid time, so its charges stay refunds. A charge that could not be read for a week is held for a person.
- cd2473f: Schedule the subscriber in the same commit as a new hold on a first payment, so a late payment remains under review even if the worker stops.

## 0.6.0

### Minor Changes

- b322977: Add subscription decisions, renewal reconciliation, durable grant results and in-memory subscription storage.

## 0.5.0

### Minor Changes

- d57589c: Add createPayments to the core entry point for hosted checkouts, settlement, background retries and manual hold resolution.
- 0c9a706: New entry point `@nehorai/payments/core`: the contract of the shared payments core, for one-time payments. It holds the records (`Checkout`, `ProviderAttempt`, `PaymentFact` with its `Disposition` and `Hold`, `Effect`), the storage interface (`PaymentsStorage`, whose one write is an all-or-nothing `commit` checked by record version), the pure functions that open, settle and cancel a checkout (`openCheckout`, `recordPage`, `decideCheckout`, `cancelCheckout`) and run its effects, and `InMemoryPaymentsStorage` for tests. What a paid order gives is the app's own `fulfil` handler. Nothing runs on it yet: the settle runtime, the database storages and the Next.js adapter follow. Existing exports are unchanged; the adapters are released with it so their peer range accepts this core.

## 0.4.0

### Minor Changes

- c4654bd: Typed provider results, additive: `ProviderResult`, `ReadResult` / `MutationResult` (a read is never `not_sent` or `unknown_outcome`; a mutation is never merely `unavailable`), `ProviderError` with `kind`, `retryable`, `providerCode`, `httpStatus` and the `evidence` ids an uncertain outcome is reconciled from, `Listing` with `complete`, a three-valued `Lookup` (`found` / `proven_absent` / `unknown`) and `proven_absent` stamped with `listedFrom` (when its listing was read), `lookupPermitsCreate(lookup, capability, attemptEndedAt)`, which permits a create only from a well-formed `proven_absent` read at least the provider's documented visibility bound (`visibilityBoundSeconds`, null when none) after the attempt ended (rule N2), `ProviderPaymentStatus` and `RecurringStatus` with an explicit `unknown`, `recurringMayBill`, and per-operation capabilities. Existing APIs are unchanged. The adapters are released with it so their peer range accepts this core.

### Patch Changes

- 4ff6914: The core's process-wide state (signature verifiers, the services singleton, and the deprecated circuit-breaker and routing-engine singletons) is now shared by every entry point (`@nehorai/payments`, `/utils`, `/factory`, `/services`, ...) and by both builds (ESM and CJS). Before, each entry bundled its own copy, and an app that loaded both builds had two: a signature verifier registered through one was not seen through the other, and each created its own services singleton.
- a5414e6: Mark with JSDoc `@deprecated` the exports that no app uses, as the compatibility path until the core's 1.0 major removes them. Nothing is removed and no runtime behaviour changes. Deprecated: the orchestrator, routing engine and circuit breaker (and the matching `PaymentServices` / `PaymentServicesConfig` properties) in `@nehorai/payments`; every handler and action factory in `@nehorai/payments-nextjs`; the routing helpers and `ISRAELI_BIN_RANGES` in `@nehorai/payments-il`; `addStripeProvider` in `@nehorai/payments-stripe`; and the schema tables, repositories and circuit breaker storage in `@nehorai/payments-drizzle`. Every export an app consumes keeps working.
