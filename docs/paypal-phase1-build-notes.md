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

The application owns the purchase transaction and saved answers. First return any saved answer or existing delivery. For a **new** grant call `runtime.confirmCapture(paymentKey)` outside the transaction. A false answer means block. Throwing means retry without saving a refusal. Recheck the purchase and attempt when saving either answer. In the transaction that writes the credits, call `runtime.canGrant(paymentKey, reader)` again. For Firestore use `storage.grantReader(tx)`. For Postgres bind the adapter to the same transaction with appropriate serialization and retry on conflicts. The default reader alone cannot make a separate credit write atomic.

Handled evidence remains disqualifying for new grants. A pending capture without return evidence waits. An unreadable response with evidence blocks. Without evidence an unreadable response retries, while an otherwise valid order missing the payment refuses. One authenticated client belongs to one merchant. PayPal may omit the payee, so the configured account, order, CAPTURE intent, reference fields and totals must agree, and any explicit payee must match.

## Owner decisions and interpretations

- Use `listUnhandled()` and `bookingContext(paymentKey)`. Pass the displayed `factVersion` on refund or loss proof. For additional money after any booking also send `additional: true`. Include `eventId` to handle that evidence in the booking commit. For the same money call `markHandled(eventId, { by, note }, bookingId)`. Other digests require separate review. An identical replay with an old version returns its prior result without writing.
- A resolved hold handles the read evidence present for that order. Webhook events retain their independent desk actions. Main may leave an unsure sale undecided until watch end. Only handled return evidence changes completeness. A fresh pending capture remains uncertain. The ordinary decision, overlap rules and read freshness stay intact.
- Call `settle(checkoutId)` for the captured action. After 15 minutes `notCaptured(checkoutId, { by, note })` requires a fresh complete empty read without evidence. It saves the decision and makes the checkout due for ordinary settlement. Cancellation stays disabled, including after the owner decision. A later capture follows the original order's late-payment policy. Use `latePayment: 'grant'` for eligible credit packs.
- `closeReadMark(markId, { by, note })` is available after 15 minutes. A pending delivery is blocked atomically. If the mark predates the payment, a checkout flag blocks automatic delivery when the sale arrives. An owner release rereads the order. Evidence from a late worker is still recorded.
- The spec describes both independent evidence persistence and closing the mark with the evidence. The first commit attempts both. On conflict the worker rereads the event, retries missing evidence independently of the mark, and closes its own open mark separately. A failed evidence write leaves the mark open and prevents the decision.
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
| Storage contract | `packages/payments-conformance/src/storage.ts` on memory, Firestore and Postgres. `packages/payments-firestore/__tests__/grant.emulator.test.ts` checks transaction reads |
