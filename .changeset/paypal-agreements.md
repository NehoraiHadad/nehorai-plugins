---
'@nehorai/payments-paypal': minor
---

PayPal subscriptions on the payments core.

`createPaypalCheckoutProvider` takes `subscriptions: { app, productName, brandName?, catalog }` and returns `agreements`,
the provider of an `agreement` source. It creates the product and each monthly plan on demand, keeps their ids in the
app's `catalog` store, and checks the plan at PayPal before every approval link. `page.plan` names what is sold.
Subscription webhooks trigger an immediate read. Refunds, reversals and disputes of a subscription sale reach the owner's
desk. Subscribe the webhook to `BILLING.SUBSCRIPTION.*` and `PAYMENT.SALE.*`. Credit packs are unchanged.
