---
"@nehorai/payments-sumit": minor
---

`SumitTokenPayments`: SUMIT's single-call token flow (design D18), with typed results.

- `beginTokenize` opens SUMIT's hosted card page in `Mode=TokenizeOnly` (`/creditguy/gateway/beginredirect/`). It returns the link and no expiry: the swagger documents none.
- `chargeWithToken` (`/billing/payments/charge/`) and `subscribeWithToken` (`/billing/recurring/charge/`) make one money call with `CreditCard_Token`; the amount is the final amount charged (`VATIncluded: true`). They are `ok` only when SUMIT answers HTTP 200 with exactly what was asked for: a valid card payment of that amount and currency, every field readable, no contradicting customer or payment method (and, for a subscription, exactly one standing order). A decline is `rejected` only when it is clean: no document, no standing order, nothing unreadable. Anything else that was sent (a timeout, a reset, a redirect, any status but 200, a BusinessError, an unclear answer) is `unknown_outcome` carrying the ids the answer named as `evidence`, never retried inside the adapter; `not_sent` only when the DNS lookup or connect provably failed.
- `findPaymentByReference` and `findRecurringByReference` give nothing stronger than the evidence (`decideLookup`, `classifyPayments`, `classifyRecurringItems`): `found` only on a positive echo of our reference (a standing order's `Description`; no payment field carries one) with nothing else that may be ours (`SUMIT_VERIFIED` lists the provider behaviour that could rule objects out: none yet), `proven_absent` only from a complete, readable listing with nothing that may be ours, otherwise `unknown` with candidates. SUMIT documents no visibility bound, so `lookupPermitsCreate` never permits a create from them (rule N2).
- `SumitTokenRecurringItem`, `SUMIT_MAX_AMOUNT_MINOR`, `SUMIT_TOKEN_CAPABILITIES`, `mapRecurringStatus` (SUMIT status 3 is `blocked`, not terminal) and `mapPaymentStatus`.

The tokenize return parameters, 3-D Secure, the token's lifetime, the meaning of payment fields, paging and other points are unverified until the sandbox checklist (`docs/sandbox-checklist.md`) is run in the SUMIT test organization.
