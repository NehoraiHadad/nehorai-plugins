---
'@nehorai/payments-paypal': minor
---

PayPal subscriptions on the payments core.

`createPaypalCheckoutProvider` takes `subscriptions: { app, productName, brandName?, catalog }` and returns `agreements`,
the provider of an `agreement` source. It creates the product and each monthly plan on demand, keeps their ids in the
app's `catalog` store, and checks the plan at PayPal before every approval link. `page.plan` names what is sold.
Subscription webhooks trigger an immediate read, and one that names an agreement we do not know yet stores it. Refunds, reversals and disputes of a subscription sale reach the owner's
desk. Subscribe the webhook to `BILLING.SUBSCRIPTION.*` and `PAYMENT.SALE.*`. Credit packs are unchanged.

Error messages no longer repeat PayPal's free text, which may hold what the buyer typed. `mapPaypalError` and every
`error` string of `PaypalProvider` now name the operation, the HTTP status and PayPal's codes, for example
`PayPal POST /v2/checkout/orders failed (HTTP 422, UNPROCESSABLE_ENTITY, CURRENCY_NOT_SUPPORTED)`. `errorCode` is
PayPal's error name when it is a code, and the HTTP status otherwise. Code that searched these messages for PayPal's
wording must use `errorCode`. `PaypalRuntime` has a new method, `observeAgreement`, which `createPayments` provides.
