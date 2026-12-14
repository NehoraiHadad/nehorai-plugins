---
"@nehorai/payments-sumit": minor
---

`SumitTokenPayments`: SUMIT's single-call token flow (design D18), with typed results.

- `beginTokenize` opens SUMIT's hosted card page in `Mode=TokenizeOnly` (`/creditguy/gateway/beginredirect/`).
- `chargeWithToken` (`/billing/payments/charge/`) and `subscribeWithToken` (`/billing/recurring/charge/`) make one money call with `CreditCard_Token`. A timeout, a reset, a 5xx or any unclear answer after sending is `unknown_outcome`, never retried inside the adapter.
- `findPaymentByReference` and `findRecurringByReference` return `found`, `proven_absent` (only from a complete listing) or `unknown` with candidates.
- `SUMIT_TOKEN_CAPABILITIES`, `mapRecurringStatus` (SUMIT status 3 is `blocked`, not terminal) and `mapPaymentStatus`.

The tokenize return parameters, 3-D Secure, the token's lifetime and other points are unverified until the sandbox checklist (`docs/sandbox-checklist.md`) is run in the SUMIT test organization.
