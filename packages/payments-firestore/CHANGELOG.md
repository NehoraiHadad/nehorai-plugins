# @nehorai/payments-firestore

## 0.7.1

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

## 0.7.0

### Minor Changes

- ffc6680: A subscriber may hold subscriptions on several provider accounts.
  
  - `Subscription.account` names the account each new subscription is billed on. Older records have none: the
    subscriber's own account applies (`accountOf`). No backfill is needed.
  - `subscribersByCustomer(account, customerId)` matches the account and the customer of the same subscription. Before, it
    compared the account of the subscriber's first purchase, so a renewal on any other account was never found. Custom
    storage implementations must do the same (`hasCustomer`); the conformance suite checks it.
  - Postgres: apply `sql/0006_payments_subscription_accounts.sql` after 0002. Firestore needs no change of indexes or data.

### Patch Changes

- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
  - @nehorai/payments@0.15.0

## 0.6.0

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

### Patch Changes

- Updated dependencies [2b05d76]
  - @nehorai/payments@0.14.0

## 0.5.2

### Patch Changes

- Updated dependencies [a8cdb01]
  - @nehorai/payments@0.13.0

## 0.5.1

### Patch Changes

- Updated dependencies [f3aebee]
  - @nehorai/payments@0.12.0

## 0.5.0

### Minor Changes

- c1562b6: Add account-routed PayPal credit pack capture, durable webhook and order evidence, and manual refund and chargeback controls. Apply Postgres migration 0004 before enabling this version. Custom storage implementations need the new event and read mark queries.

### Patch Changes

- Updated dependencies [c1562b6]
  - @nehorai/payments@0.11.0

## 0.4.2

### Patch Changes

- 035300b: Allow subscribers to undo a user cancellation before paid access expires. SubscriptionProvider now requires activePaymentMethod. SUMIT reads the current method before scheduling the replacement on the original renewal date. Update the Firestore peer range for payments 0.10. Existing subscriber documents need no migration.
- Updated dependencies [035300b]
  - @nehorai/payments@0.10.0

## 0.4.1

### Patch Changes

- 4ee158e: Keep ambiguous standing orders under review until terminal reads or a recorded operator decision. Track matching items during creation, reconcile late create responses with list reads, and allow documented resolution of missing bound orders. Preserve conflicting recurring item ids across renewal scan retries. Batch renewal scans within the Firestore transaction limit and checkpoint only after all rows are stored.

## 0.4.0

### Minor Changes

- 8dd8a0a: Upgrade with payments 0.9 for versioned provider activity. Allow server access to Firestore's `<prefix>_provider_activity` collection. No new Firestore index or Postgres migration is required.

### Patch Changes

- Updated dependencies [8dd8a0a]
  - @nehorai/payments@0.9.0

## 0.3.0

### Minor Changes

- d578ea2: Require the frozen price for held deliveries and remove the amount override. Check the new result.ok on resolveHold, resolveOwed and admitHeld. Identify alerts, notify operators of new obligations and expose openHolds and openOwed on the runtime. Both return { rows, more }. Holds show whether payment was proven and obligations with missing payments have no actions. Subscription stores must implement subscribersWithOpenOwed. Use the updated Postgres migration 0003 and index existing Firestore subscribers with open obligations.
- 64b24fe: Track manual refunds, disputes and credit notes. Check result.ok on every refund operation. Replace refund notes on holds and owed entries with proof. Apply the third Postgres migration before upgrading any app. Update adapter peer ranges for the new core.

### Patch Changes

- 588279b: Serialize delivery by paymentKey and store refusals per attempt. Allow fulfil to report blocked delivery, hold the payment and notify the app through close after final resolution.
- Updated dependencies [588279b]
- Updated dependencies [d578ea2]
- Updated dependencies [64b24fe]
  - @nehorai/payments@0.8.0

## 0.2.1

### Patch Changes

- 6c25e47: Pass the standing order's customer ID to cancellation and retain provider evidence for renewal comparisons. Update the adapters' payments peer range.
- Updated dependencies [6c25e47]
  - @nehorai/payments@0.7.0

## 0.2.0

### Minor Changes

- 62b34f5: Implement `SubscriptionStorage` for Firestore: store `subscriber`, `scan`, and `pending` records with optimistic locking, add `dueSubscribers`, `duePending`, and `subscribersByCustomer` using derived index fields, and document the required composite index.

### Patch Changes

- b322977: Update the payments peer range for the new core contracts.
- Updated dependencies [b322977]
  - @nehorai/payments@0.6.0

## 0.1.0

### Minor Changes

- 748a821: Add `@nehorai/payments-firestore` implementing `PaymentsStorage` from `@nehorai/payments/core` on `firebase-admin/firestore` (`createFirestorePaymentsStorage(db, { collection? })`). Stores each record type in its own collection under a configurable prefix (default `payments_core`) with JSON-serialized records, safe document ID encoding, single-transaction optimistic-locking `commit` (up to Firestore's 500-write transaction limit), and indexed queries (`latestCheckout`, `dueCheckouts`, `dueEffects`, `openHolds`).

### Patch Changes

- Updated dependencies [d57589c]
- Updated dependencies [0c9a706]
  - @nehorai/payments@0.5.0
