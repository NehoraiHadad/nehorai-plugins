---
"@nehorai/payments-sumit": patch
---

`checkoutOutcome` can now reach `paid`. SUMIT's `payments/list` leaves out the authorization number and document of an approved payment (recorded on the test organization, 2026-12-15), so 0.10.0 judged every approved hosted-page payment `unknown`. `findPaymentsByReference` now reads each valid attempt of ours with `payments/get` and judges the whole payment; when that read fails or disagrees with the listing, or the listing disagrees with itself, the outcome stays `unknown`. A listed standing-order payment no longer keeps other checkouts in its window `unknown` for the missing number. Do not use 0.10.0 for checkouts.

`subscribeOnSavedMethod`: a first charge made at once is `ok`. SUMIT words that approval differently from its reads, and it was judged `unknown_outcome`.

`findRecurringByReference`: the standing order carrying the reference is `found` also when the customer has others, canceled ones included; it was `unknown`.

`SumitDocumentProvider`: a listed document's date with no offset is read as Israel time (it was read in the server's zone). Dates with an offset, as every recorded row has, are unchanged.
