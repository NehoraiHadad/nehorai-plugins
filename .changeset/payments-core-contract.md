---
"@nehorai/payments": minor
"@nehorai/payments-sumit": patch
"@nehorai/payments-paypal": patch
"@nehorai/payments-nextjs": patch
"@nehorai/payments-il": patch
"@nehorai/payments-stripe": patch
"@nehorai/payments-drizzle": patch
---

New entry point `@nehorai/payments/core`: the contract of the shared payments core, for one-time payments. It holds the records (`Checkout`, `ProviderAttempt`, `PaymentFact` with its `Disposition` and `Hold`, `Effect`), the storage interface (`PaymentsStorage`, whose one write is an all-or-nothing `commit` checked by record version), the pure functions that open, settle and cancel a checkout (`openCheckout`, `recordPage`, `decideCheckout`, `cancelCheckout`) and run its effects, and `InMemoryPaymentsStorage` for tests. What a paid order gives is the app's own `fulfil` handler. Nothing runs on it yet: the settle runtime, the database storages and the Next.js adapter follow. Existing exports are unchanged; the adapters are released with it so their peer range accepts this core.
