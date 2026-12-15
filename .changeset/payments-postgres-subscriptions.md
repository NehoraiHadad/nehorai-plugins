---
"@nehorai/payments-postgres": minor
---

Implement `SubscriptionStorage` for Postgres: ship `sql/0002_payments_subscriptions.sql` with generated index columns, partial B-tree and GIN indexes, and `SECURITY DEFINER` RPCs for `dueSubscribers`, `duePending`, and `subscribersByCustomer`.
