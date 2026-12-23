---
'@nehorai/payments': minor
---

Subscriptions that the provider bills by itself (PayPal agreements), beside the standing orders we send.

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
