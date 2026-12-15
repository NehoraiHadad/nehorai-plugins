---
"@nehorai/payments-firestore": minor
---

Implement `SubscriptionStorage` for Firestore: store `subscriber`, `scan`, and `pending` records with optimistic locking, add `dueSubscribers`, `duePending`, and `subscribersByCustomer` using derived index fields, and document the required composite index.
