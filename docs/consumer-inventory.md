# Consumer inventory

A sweep of the three apps that consume the `@nehorai/*` payment packages, taken on 2026-12-14:
story-creator (origin/main `98bae60e8`), dorgames (`69807a7`) and Podcasto (`c4bd9a6f`). It lists
which exports each app actually uses, and what was decided for the rest.

| Area | story-creator | dorgames | Podcasto | Decision |
|---|---|---|---|---|
| Orchestrator (`PaymentOrchestrator`, `services.orchestrator`) | built by `createPaymentServices` (src/lib/billing/sumit.ts:48), never read | — | built via `createDrizzlePaymentServices` (src/lib/payments/index.ts:212), never read | deprecate; factory keeps building it until 1.0 |
| Routing (`RoutingEngine`, routing helpers) | — | — | `ISRAELI_ROUTING_RULES` passed as `routingRules` (index.ts:215); engine never invoked | deprecate engine and unused helpers; keep `ISRAELI_ROUTING_RULES` and the `routingRules` option |
| Circuit breaker | built by the factory, never read | — | built with Drizzle storage, never read | deprecate |
| `payments-nextjs` (12 factories) | declared 0.1.0, never imported | — | declared ^0.2.0, never imported | deprecate all |
| `payments-stripe` | — | — | `StripeProvider`, `StripeWebhookHandler` constructed if `STRIPE_SECRET_KEY` (index.ts:107-122); no route | keep (compat); deprecate unused `addStripeProvider`; construction removed in P6a |
| `payments-drizzle` | — | — | only `createDrizzlePaymentServices` (index.ts:212) | keep the factory; deprecate tables, repositories, storage |
| `payments-il` Hyp/Cardcom | — | — | constructed (index.ts:145-171); webhook checks never called | Hyp check fixed to fail closed (previous PR); routing helpers deprecated |
| `payments-sumit` | `SumitProvider`, `SumitWebhookHandler`, `SumitDocumentProvider`, `SUMIT_CURRENCY_CODES` | `SumitProvider`, `SumitWebhookHandler`, `verifySumitToken` | `SumitProvider`, `SumitWebhookHandler`, `verifySumitToken`, `parseSubscriptionReturn` | keep |
| `payments-paypal` | `addPaypalProvider`, `paypalConfigFromEnv`, `decimalStringToMinor`, provider methods | — | — | keep |
| Core misc | `createPaymentServices`, `isDocumentIssueError`, document types | — | `registerSignatureVerifier`, `resetPaymentServices`, types | keep |

## What this PR deprecates and the compatibility path

Each item below gets a JSDoc `@deprecated` on its declaration, so editors and the built `.d.ts`
files show it. `scripts/__tests__/deprecations.test.mjs` checks the built declarations.

1. `@nehorai/payments`: `PaymentOrchestrator`, `createPaymentOrchestrator`; `RoutingEngine`,
   `getRoutingEngine`, `createRoutingEngine`, `resetRoutingEngine`; `CircuitBreaker`,
   `getCircuitBreaker`, `createCircuitBreaker`, `resetCircuitBreaker`; the `PaymentServices`
   properties `orchestrator`, `routingEngine`, `circuitBreaker`; the `PaymentServicesConfig`
   options `circuitBreaker` and `circuitBreakerStorage`. The `routingRules` option is not
   deprecated (Podcasto passes it).
2. `@nehorai/payments-nextjs`: all 12 handler and action factories (`createWebhookRouteHandler`,
   `createTokenWebhookRouteHandler`, `createIntentsRouteHandler`, `createConfirmRouteHandler`,
   `createCaptureRouteHandler`, `createVoidRouteHandler`, `createMethodsRouteHandler`,
   `createTransactionsRouteHandler`, `createProvidersRouteHandler`, `createHealthRouteHandler`,
   `createCapturePaymentAction`, `createInitiatePaymentAction`). No app imports the package and the
   handlers are built on the orchestrator; it is rebuilt as the framework adapter of the new core.
3. `@nehorai/payments-il`: `isIsraeliCard`, `getCardIssuer`, `getOptimalProvider`,
   `getFallbackProviders`, `getProviderFeePercent`, `ISRAELI_BIN_RANGES`. `ISRAELI_ROUTING_RULES`,
   `HypProvider`, `CardcomProvider` and their webhook handlers are kept.
4. `@nehorai/payments-stripe`: `addStripeProvider` only. `StripeProvider` and
   `StripeWebhookHandler` stay (Podcasto constructs them).
5. `@nehorai/payments-drizzle`: the schema tables (`paymentTransactions`, `paymentMethods`,
   `paymentWebhookEvents`, `paymentAuditLog`, `providerHealth`), the repository classes and
   `createDrizzleRepositories`, `DrizzleCircuitBreakerStorage` and
   `createDrizzleCircuitBreakerStorage`. No app imports them, no app schema defines these tables,
   and the core's P2 Postgres storage adapter does not reuse them. `createDrizzlePaymentServices`
   is kept (Podcasto calls it).

Nothing is removed before `@nehorai/payments` 1.0, and every consumed export keeps working
unchanged.
