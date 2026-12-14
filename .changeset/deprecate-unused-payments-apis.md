---
"@nehorai/payments": patch
"@nehorai/payments-nextjs": patch
"@nehorai/payments-il": patch
"@nehorai/payments-stripe": patch
"@nehorai/payments-drizzle": patch
---

Mark with JSDoc `@deprecated` the exports that no app uses, as the compatibility path until the core's 1.0 major removes them. Nothing is removed and no runtime behaviour changes. Deprecated: the orchestrator, routing engine and circuit breaker (and the matching `PaymentServices` / `PaymentServicesConfig` properties) in `@nehorai/payments`; every handler and action factory in `@nehorai/payments-nextjs`; the routing helpers and `ISRAELI_BIN_RANGES` in `@nehorai/payments-il`; `addStripeProvider` in `@nehorai/payments-stripe`; and the schema tables, repositories and circuit breaker storage in `@nehorai/payments-drizzle`. Every export an app consumes keeps working.
