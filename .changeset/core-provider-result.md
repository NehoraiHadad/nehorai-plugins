---
"@nehorai/payments": minor
"@nehorai/payments-sumit": patch
"@nehorai/payments-paypal": patch
"@nehorai/payments-nextjs": patch
"@nehorai/payments-il": patch
"@nehorai/payments-stripe": patch
"@nehorai/payments-drizzle": patch
---

Typed provider results, additive: `ProviderResult`, `ReadResult` / `MutationResult` (a read is never `not_sent` or `unknown_outcome`; a mutation is never merely `unavailable`), `ProviderError` with `kind`, `retryable`, `providerCode`, `httpStatus` and the `evidence` ids an uncertain outcome is reconciled from, `Listing` with `complete`, a three-valued `Lookup` (`found` / `proven_absent` / `unknown`) and `lookupPermitsCreate(lookup, capability, timing)`, which permits a create only on `proven_absent` from a lookup that started at least the provider's documented visibility bound (`visibilityBoundSeconds`, null when none) after the attempt ended (rule N2), `ProviderPaymentStatus` and `RecurringStatus` with an explicit `unknown`, `recurringMayBill`, and per-operation capabilities. Existing APIs are unchanged. The adapters are released with it so their peer range accepts this core.
