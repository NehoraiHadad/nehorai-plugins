---
'@nehorai/payments': minor
---

Subscriptions that the provider bills by itself (PayPal agreements), beside the standing orders we send.

`subscriptions.providers` takes a list: at most one `standing_order` source and any number of `agreement`
sources. `subscribe` takes an optional `account`; a subject still has one live or pending subscription in all.
Each read of an agreement decides its sales in the order they were charged. Access advances only from delivered
sales, a returned payment is never granted, and a cancellation counts only once a read shows it.
The single `{ provider, account, salesEnabled }` form is unchanged.
