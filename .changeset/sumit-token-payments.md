---
"@nehorai/payments-sumit": minor
---

`SumitTokenPayments`: SUMIT's single-call token flow (design D18), with typed results.

- `beginTokenize` opens SUMIT's hosted card page in `Mode=TokenizeOnly` (`/creditguy/gateway/beginredirect/`).
- `chargeWithToken` (`/billing/payments/charge/`) and `subscribeWithToken` (`/billing/recurring/charge/`) make one money call with `CreditCard_Token`; the amount is the final amount charged (`VATIncluded: true`). They are `ok` only for a valid payment of exactly that amount and currency (and exactly one standing order). A timeout, a reset, a redirect, a 5xx, a BusinessError that carries data, or any other unclear answer after sending is `unknown_outcome`, never retried inside the adapter.
- `findPaymentByReference` and `findRecurringByReference` return `found` or `proven_absent` only from a complete, fully readable listing, and otherwise `unknown` with candidates.
- `SumitTokenRecurringItem`, `SUMIT_MAX_AMOUNT_MINOR`, `SUMIT_TOKEN_CAPABILITIES`, `mapRecurringStatus` (SUMIT status 3 is `blocked`, not terminal) and `mapPaymentStatus`.

The tokenize return parameters, 3-D Secure, the token's lifetime and other points are unverified until the sandbox checklist (`docs/sandbox-checklist.md`) is run in the SUMIT test organization.
