# @nehorai/payments-firestore

## 0.1.0

### Minor Changes

- 748a821: Add `@nehorai/payments-firestore` implementing `PaymentsStorage` from `@nehorai/payments/core` on `firebase-admin/firestore` (`createFirestorePaymentsStorage(db, { collection? })`). Stores each record type in its own collection under a configurable prefix (default `payments_core`) with JSON-serialized records, safe document ID encoding, single-transaction optimistic-locking `commit` (up to Firestore's 500-write transaction limit), and indexed queries (`latestCheckout`, `dueCheckouts`, `dueEffects`, `openHolds`).

### Patch Changes

- Updated dependencies [d57589c]
- Updated dependencies [0c9a706]
  - @nehorai/payments@0.5.0
