---
"@nehorai/payments-firestore": minor
---

Add `@nehorai/payments-firestore` implementing `PaymentsStorage` from `@nehorai/payments/core` on `firebase-admin/firestore` (`createFirestorePaymentsStorage(db, { collection? })`). Stores each record type in its own collection under a configurable prefix (default `payments_core`) with JSON-serialized records, safe document ID encoding, single-transaction optimistic-locking `commit` (up to Firestore's 500-write transaction limit), and indexed queries (`latestCheckout`, `dueCheckouts`, `dueEffects`, `openHolds`).
