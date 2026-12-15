# @nehorai/payments

## 0.4.0

### Minor Changes

- c4654bd: Typed provider results, additive: `ProviderResult`, `ReadResult` / `MutationResult` (a read is never `not_sent` or `unknown_outcome`; a mutation is never merely `unavailable`), `ProviderError` with `kind`, `retryable`, `providerCode`, `httpStatus` and the `evidence` ids an uncertain outcome is reconciled from, `Listing` with `complete`, a three-valued `Lookup` (`found` / `proven_absent` / `unknown`) and `proven_absent` stamped with `listedFrom` (when its listing was read), `lookupPermitsCreate(lookup, capability, attemptEndedAt)`, which permits a create only from a well-formed `proven_absent` read at least the provider's documented visibility bound (`visibilityBoundSeconds`, null when none) after the attempt ended (rule N2), `ProviderPaymentStatus` and `RecurringStatus` with an explicit `unknown`, `recurringMayBill`, and per-operation capabilities. Existing APIs are unchanged. The adapters are released with it so their peer range accepts this core.

### Patch Changes

- 4ff6914: The core's process-wide state (signature verifiers, the services singleton, and the deprecated circuit-breaker and routing-engine singletons) is now shared by every entry point (`@nehorai/payments`, `/utils`, `/factory`, `/services`, ...) and by both builds (ESM and CJS). Before, each entry bundled its own copy, and an app that loaded both builds had two: a signature verifier registered through one was not seen through the other, and each created its own services singleton.
- a5414e6: Mark with JSDoc `@deprecated` the exports that no app uses, as the compatibility path until the core's 1.0 major removes them. Nothing is removed and no runtime behaviour changes. Deprecated: the orchestrator, routing engine and circuit breaker (and the matching `PaymentServices` / `PaymentServicesConfig` properties) in `@nehorai/payments`; every handler and action factory in `@nehorai/payments-nextjs`; the routing helpers and `ISRAELI_BIN_RANGES` in `@nehorai/payments-il`; `addStripeProvider` in `@nehorai/payments-stripe`; and the schema tables, repositories and circuit breaker storage in `@nehorai/payments-drizzle`. Every export an app consumes keeps working.
