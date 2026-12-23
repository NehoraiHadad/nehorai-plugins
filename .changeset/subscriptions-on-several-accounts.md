---
'@nehorai/payments': minor
'@nehorai/payments-firestore': minor
'@nehorai/payments-postgres': minor
---

A subscriber may hold subscriptions on several provider accounts.

- `Subscription.account` names the account each new subscription is billed on. Older records have none: the
  subscriber's own account applies (`accountOf`). No backfill is needed.
- `subscribersByCustomer(account, customerId)` matches the account and the customer of the same subscription. Before, it
  compared the account of the subscriber's first purchase, so a renewal on any other account was never found. Custom
  storage implementations must do the same (`hasCustomer`); the conformance suite checks it.
- Postgres: apply `sql/0006_payments_subscription_accounts.sql` after 0002. Firestore needs no change of indexes or data.
