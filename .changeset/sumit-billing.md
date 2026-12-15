---
"@nehorai/payments-sumit": minor
---

`SumitBilling`: SUMIT's hosted billing page, then typed reads and a pinned standing order (design D18, option B; `docs/billing-flow-design.md`). Card data never reaches the app.

- `beginCheckout` opens `/billing/payments/beginredirect/` with our reference as `ExternalIdentifier`, `ExpirationHours` (1–240), one payment (`MaximumPayments: 1`) and `saveCard` (`PreventSavingPaymentMethod` for a one-time purchase). It returns the link, the total and when the page expires. `readCheckoutReturn` reads the `OG-*` return parameters as an untrusted hint.
- `getPayment` and `findPaymentsByReference` read payments whole and closed against the 2026-12-14 swagger. `checkoutOutcome` judges every attempt on a reference: `paid`, `paid_more_than_once`, `paid_wrong_amount`, `not_paid` (with its declines, from a complete listing), or `unknown`.
- `subscribeOnSavedMethod` creates the standing order on the first payment's saved card, always pinned with `PaymentMethod: { ID }`, starting today or on `dateStart`. `cancelRecurring` and `findRecurringByReference` complete the subscription.
- Every answer is read by an iterative strict parser: any depth, no key named twice, ids as exact int64 text, amounts as exact decimals. The envelope and every object are closed. A mutation returns `unknown_outcome` with every id the body named as evidence, unless the answer is a clean judged success or decline. `not_sent` only from fetch's own error around a refused connect or a failed DNS lookup.
- `SUMIT_BILLING_CAPABILITIES` declare no visibility bound, so `lookupPermitsCreate` never permits a create from these lookups.

The approved-payment path (the return, `payments/get`, the pinned standing order) is still to be recorded live; see `docs/sandbox-checklist.md`.
