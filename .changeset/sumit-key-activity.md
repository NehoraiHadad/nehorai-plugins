---
"@nehorai/payments-sumit": minor
---

Use `const judge = await provider.observe(checkouts)` then `await judge(checkout)` to confirm individual payments. `SumitBilling.listCheckouts(window)` shares a listing and exposes `find(reference, startMs?)`. An incomplete shared listing gets a separate read for each shorter window. A failed first page does not. A company mismatch yields `unreadable` without reading. Monitor `listing_incomplete` alerts.

Enable authenticated key maintenance with a single narrow payments listing. Upgrade to payments 0.9, use the SUMIT company ID as the merchant account, keep `runDue` scheduled during idle periods and route `provider_rejected` alerts to operators.
