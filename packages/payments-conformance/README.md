# Payments storage conformance

Run `runPaymentsStorageSuite` from `@nehorai/payments-conformance/storage`
with a fresh store per case. The suite includes the `providerActivity` record
introduced in payments 0.9. A store must round-trip the clock, reject a stale
claim and keep it out of the checkout and effect queues.

The subscription fixture implements the batch `observe` contract. Each call
captures one listing and returns a function to judge one checkout at a time.

Run `pnpm --filter @nehorai/payments-conformance test` for the in-memory suite.
See the Firestore and Postgres READMEs for the same checks against the adapters.
