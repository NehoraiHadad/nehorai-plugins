---
'@nehorai/payments': minor
'@nehorai/payments-firestore': minor
'@nehorai/payments-postgres': minor
'@nehorai/payments-conformance': minor
---

A subscription is no longer ended for non-payment while a renewal is still being decided.

After an outage longer than `endUnpaidAfterDays`, the worker checked subscribers before it decided the renewals
the account scan had just found: it stopped the subscription as unpaid and cancelled the standing order at the
provider although the customer had paid on time. The same happened when the payment list could not be read.
Non-payment is now concluded only when a complete payment list covers the unpaid deadline and no renewal found
for that subscription (naming its standing order) is still undecided; until then the subscriber is checked again.

`SubscriptionStorage` gains `undecidedPending(account, customerId)`. Custom storage implementations must add it.
Postgres: apply `sql/0005_payments_undecided_pending.sql` after 0004 and add `payments_core_undecided_pending` to the
set-returning RPCs of the database client (README example). Firestore needs no new field or index.
