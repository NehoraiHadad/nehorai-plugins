# @nehorai/payments-firestore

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
