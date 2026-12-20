# PayPal phase 1 library integration

The contract is [PayPal core semantics](paypal-core-semantics.md). This branch starts at the design commit on `ff51073`. It includes no Story Creator changes. The owner still needs to run the sandbox checks before enabling sales.

## Setup and operator checks

1. Apply the exported Postgres migration `0004_payments_evidence.sql` after 0003. Include its four set-returning RPCs in the database client. Firestore uses single-field indexes on the new provider event and read mark collections. Custom storage implementations must support the four new queries.
2. Set one PayPal merchant **ID** per environment and account. Use that ID for `merchantAccount`, since the adapter compares it to any merchant IDs PayPal sends. Never mix sandbox and live records. Construct `createPaypalCheckoutProvider(client, { merchantAccount })` with a configured webhook ID. Supply the account providers through `createPayments({ providers, ... })` and configure `refunds.reversed`. The legacy single-provider option remains available. Use the registry for mixed databases.
3. Register `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.PENDING`, `PAYMENT.CAPTURE.DENIED` and `PAYMENT.CAPTURE.DECLINED` where available. Include **all** of `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.REFUND.PENDING`, `PAYMENT.REFUND.FAILED`, `PAYMENT.CAPTURE.REVERSED`, `CUSTOMER.DISPUTE.CREATED`, `CUSTOMER.DISPUTE.UPDATED` and `CUSTOMER.DISPUTE.RESOLVED`. Forward the original text and transmission headers to `provider.handleWebhook(runtime, params)`. Return the numeric HTTP status unchanged. No parsed-body reconstruction. The existing standalone PayPal API is separate. The core adapter has no refund operation.
4. Open only `credit_pack` orders. On the buyer return, call `approveReference(reference, account, providerOrderId)`. A matching approval webhook can do the same. Other recognized sale notifications trigger a bound read. Unroutable sale shapes are retained as other events. Routine settlement, cancellation and sweeps never initiate capture.
5. Run `runDue` regularly and `dailyCheck()` once per day. The capture alert is scheduled with the sent attempt and checked against the attempt at dispatch. The sweep also checks stuck marks. Alerts depend on the application's outbox runner.
6. Verify one delivered sale, a dashboard refund, both dispute outcomes and a reversal in sandbox. Check that each notification appears once, replay does nothing, and only an explicit desk booking requests credit recovery.

## Delivery boundary

The application owns the purchase transaction and saved answers. First return any saved answer or existing delivery. For a **new** grant call `runtime.confirmCapture(paymentKey)` outside the transaction. A false answer means block. Throwing means retry without saving a refusal. Recheck the purchase and attempt when saving either answer. In the transaction that writes the credits, call `runtime.canGrant(paymentKey, reader)` again. For Firestore pass an async `checkGrant(tx)` to `addCreditsIdempotent`. Read the saved attempt answer with `tx.get` and run `runtime.canGrant(paymentKey, storage.grantReader(tx))`. Throw on refusal and let retryable read errors propagate. The check runs again on each new grant attempt. Replays and conflicting payment references return before the check. For Postgres use [runPostgresGrantTransaction](../packages/payments-postgres/README.md#granting-credits) on one dedicated connection for the check and credit write. Retry the entire transaction on serialization failure or deadlock. Use the updated 0004 migration, which includes the grant guards, two grant functions and a GIN index for multi-capture evidence. Databases using the earlier draft need these additions before using this helper. The default reader alone cannot make a separate credit write atomic.

Handled evidence remains disqualifying for new grants. A pending capture without return evidence waits. An unreadable response with evidence blocks. Without evidence an unreadable response retries, while an otherwise valid order missing the payment refuses. One authenticated client belongs to one merchant. PayPal may omit the payee, so the configured account, order, CAPTURE intent, reference fields and totals must agree, and any explicit payee must match.

## Postgres grant locks and retention

Migration 0004 locks the linked checkout before its payment, matching the commit function. Install the updated `payments_core_grant_get` definition if using the earlier draft. Retry the entire transaction on 40001 or 40P01, including deadlocks involving application tables.

Keep `grant_guards` alongside payment history. There is one live row per distinct account and order or capture key touched by evidence or a grant. Repeated reads, retries and notifications update the same row. The table grows with distinct payment references, and ordinary vacuum reclaims obsolete row versions.

A one-day cutoff would be unsafe. The grant transaction has no enforced lifetime. If a writer creates a guard after a grant's snapshot and cleanup deletes it before validation, the grant can insert an apparently new guard and miss the intervening evidence. Any future pruning must establish that no older snapshot can still validate, for example during maintenance with all grants and writers drained.

## Owner decisions and interpretations

- Use `listUnhandled()` and `bookingContext(paymentKey)`. Pass the displayed `factVersion` on refund or loss proof. Open disputes count as bookings for overlap. Resolving a dispute does not count its own opening amount twice. For additional money after any booking also send `additional: true`. Include `eventId` to handle that evidence in the booking commit. For the same money call `markHandled(eventId, { by, note }, bookingId)`. Other digests require separate review. An identical replay with an old version returns its prior result without writing.
- Only dismissal handles the read evidence present for that order. Release as fulfilled requires a fresh positive read and refuses any stored event that would block a grant, even after handling. Webhook events retain their independent desk actions. Main may leave an unsure sale undecided until watch end. Only handled return evidence changes completeness. A fresh pending capture remains uncertain. The ordinary decision, overlap rules and read freshness stay intact.
- Call `settle(checkoutId)` for the captured action. After 15 minutes `notCaptured(checkoutId, { by, note })` requires a fresh complete empty read without evidence. It saves the decision and makes the checkout due for ordinary settlement. Cancellation stays disabled, including after the owner decision. A later capture follows the original order's late-payment policy. Use `latePayment: 'grant'` for eligible credit packs.
- `closeReadMark(markId, { by, note })` is available after 15 minutes. A pending delivery is blocked atomically. If the mark predates the payment, a checkout flag blocks automatic delivery when the sale arrives. An owner release rereads the order. Evidence from a late worker is still recorded.
- The spec describes both independent evidence persistence and closing the mark with the evidence. The first commit attempts both. On conflict the worker rereads the event, retries missing evidence independently of the mark, and closes its own open mark separately. A provider read that throws closes its mark and propagates the error. A failed evidence write leaves the mark open and prevents the decision.
- The stored provider kind keeps PayPal manual-only even after merchant rotation or deregistration. A legacy single provider cannot supply proof for another PayPal account. Unregistered SUMIT facts can still be booked, listed and delivered. Provider calls still require registration in registry mode. A failed mark scan reports a separate run error and reversal reminders still run within the sweep deadline.
- A capture POST starts its 60-second timeout after OAuth. HTTP 4xx responses except 408, 409 and 429 fail the attempt with provider cause. Those exceptions, network failures, timeouts, 5xx and successful responses missing a capture ID leave the outcome unknown.
- Keep unlinked reversal events for review. A reversal resource ID alone does not identify the capture.
- Verification uses PayPal's postback endpoint. Only a positive verification can reach the malformed-body fallback. PayPal itself can reject invalid JSON, which remains non-2xx. Tests simulate a positive verification for that case. Unknown verified notifications retain allowlisted fields only.
- The repository's changeset checker required an explicit base. With no argument it now uses the CI base `origin/main`. Explicit refs still take precedence.

## Regression coverage

Numbering follows the regression table from top to bottom, with P1 last.

| Rows | Coverage |
| --- | --- |
| 1, 10, 14 | `packages/payments-paypal/__tests__/phase1.test.ts` with Orders v2, Payments v2 and dispute response shapes in `core-fixture.ts` and inline webhook fixtures |
| 2–7, 9, 11–13, 15, 17, 20 | `packages/payments/__tests__/paypal-phase1.test.ts` with a fake provider, clock, outbox and memory storage. Rows 4, 5, 7, 12 and 17 also exercise the PayPal adapter in `phase1.test.ts` |
| 8, 12, 18 | Library boundaries in `paypal-phase1.test.ts` with simulated saved answers, concurrent workers, grant checks and reversed handler calls. Real credit writes and unused-credit calculations belong to Story Creator |
| 16 | Story Creator purchase key test is outside this library |
| 19 | Existing core, SUMIT, subscription and conformance suites |
| Storage contract | `packages/payments-conformance/src/storage.ts` on memory, Firestore and Postgres. `packages/payments-firestore/__tests__/grant.emulator.test.ts` checks transaction reads and retry on a competing event. `packages/payments-postgres/test/postgres.test.ts` races event and mark inserts against credit writes on separate connections |

## Gate run

Tested `feat/paypal-phase1` at `1f640d1` from the repository root with the Firestore emulator and PostgreSQL 16.16. The first two commands ran concurrently.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8081 pnpm --filter @nehorai/payments-firestore test --no-file-parallelism --reporter=verbose --reporter=json --outputFile.json=/tmp/payments-firestore-1f640d1.json
PAYMENTS_TEST_DATABASE_URL=postgres://agent@127.0.0.1:55432/postgres pnpm --filter @nehorai/payments-postgres test --reporter=verbose --reporter=json --outputFile.json=/tmp/payments-postgres-1f640d1.json
```

The first Firestore run had 120 passes and one failure. `counts obligations within a subscriber and keeps rows whose payment is missing` hit Vitest's 5,000 ms timeout. The full Firestore suite ran again on its own with the same timeout and assertions. That test passed in 1,129 ms and all 121 tests passed. The timeout did not reproduce. No code or tests changed.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8081 pnpm --filter @nehorai/payments-firestore test --no-file-parallelism --reporter=verbose --reporter=json --outputFile.json=/tmp/payments-firestore-1f640d1-retry.json
```

| Run | File relative to package | Passed | Skipped | Failed |
| --- | --- | ---: | ---: | ---: |
| payments-firestore first | `__tests__/grant.emulator.test.ts` | 2 | 0 | 0 |
| payments-firestore first | `__tests__/storage.emulator.test.ts` | 111 | 0 | 1 |
| payments-firestore first | `__tests__/storage.test.ts` | 7 | 0 | 0 |
| payments-firestore rerun | `__tests__/grant.emulator.test.ts` | 2 | 0 | 0 |
| payments-firestore rerun | `__tests__/storage.emulator.test.ts` | 112 | 0 | 0 |
| payments-firestore rerun | `__tests__/storage.test.ts` | 7 | 0 | 0 |
| payments-postgres | `test/postgres.test.ts` | 114 | 0 | 0 |
| payments-postgres | `test/pglite.test.ts` | 0 | 105 | 0 |

Setting `PAYMENTS_TEST_DATABASE_URL` selects real Postgres and skips PGlite.

| File | Race test | Result |
| --- | --- | --- |
| `grant.emulator.test.ts` | retries canGrant after an outside event wins before the credit write | Passed both runs |
| `postgres.test.ts` | prevents a grant racing a matching order insert | Passed |
| `postgres.test.ts` | prevents a grant racing a matching capture insert | Passed |
| `postgres.test.ts` | prevents a grant racing a matching dispute insert | Passed |
| `postgres.test.ts` | prevents a grant racing a matching mark insert | Passed |
| `postgres.test.ts` | locks checkout before payment when a grant competes with a commit | Passed |

### Firestore credit grant check

Ran both full suites sequentially at `7228ec0` from the repository root.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8081 pnpm --filter @nehorai/credits-firestore test --no-file-parallelism --reporter=verbose --reporter=json --outputFile.json=/tmp/credits-firestore-7228ec0.json
FIRESTORE_EMULATOR_HOST=127.0.0.1:8081 pnpm --filter @nehorai/payments-firestore test --no-file-parallelism --reporter=verbose --reporter=json --outputFile.json=/tmp/payments-firestore-7228ec0.json
```

| Package | Files | Passed | Skipped | Failed |
| --- | ---: | ---: | ---: | ---: |
| credits-firestore | 15 | 442 | 0 | 0 |
| payments-firestore | 3 | 121 | 0 | 0 |

Both transaction races passed.

- `grant-guard.emulator.test.ts` — `checkGrant retries and refuses a saved answer committed outside the grant`. The retried credit transaction read the saved refusal and left the delivery, balance, journal and transaction history untouched.
- `grant.emulator.test.ts` — `retries canGrant after an outside event wins before the credit write`. The retried payment check refused the grant.
