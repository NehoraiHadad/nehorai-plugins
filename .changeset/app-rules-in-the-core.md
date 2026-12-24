---
'@nehorai/payments': minor
'@nehorai/payments-sumit': minor
'@nehorai/payments-drizzle': patch
'@nehorai/payments-firestore': patch
'@nehorai/payments-il': patch
'@nehorai/payments-nextjs': patch
'@nehorai/payments-paypal': patch
'@nehorai/payments-postgres': patch
'@nehorai/payments-stripe': patch
---

Rules and record ids that apps still wrote themselves now come from the packages.

- `renewalStanding(subscriber, sub, nowMs, money)` says whether a renewal is `not_due`, `undecided` or `past_due`.
  `readRenewalMoney(storage)` reads the money it needs, `renewalOverdue(sub, nowMs)` says when to read it, and
  `RENEWAL_SETTLING_MS` is how long a paid renewal may take to be admitted.
- `isProviderQuiet(reader, subjectId)`, `checkoutsOf(storage, orderId)`, `checkoutId`, `scanId` and `parsePaymentKey`.
- `readPayment` takes any reader with `get`, a transaction's `GrantReader` included.
- The core no longer adds SUMIT's `saveCard` to a subscription's page. `payments-sumit` saves the card itself for a
  `subscription_first` order. An app's own adapter that read `page.saveCard` must look at `checkout.order.kind`.
- `payments-sumit` exports `SUMIT_REQUEST_TIMEOUT_MS`, its default request timeout.

The adapters accept the new core version.
