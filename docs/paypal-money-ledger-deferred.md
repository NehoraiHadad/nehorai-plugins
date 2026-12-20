# Deferred: automatic PayPal money after the sale (one ledger per capture)

Status: **deferred, not approved.** On 2026-12-20 the owner chose to handle money after the sale manually in phase 1
(see `paypal-core-semantics.md`). This is draft 8 of the automation design, kept for when that changes. Its last review
(Codex, round 8) was "not approvable" with 16 findings; the next step for it is test-first, not another prose round.

Paths are relative to `packages/payments/src/core/` unless they start with `paypal/`
(`packages/payments-paypal/src/`). Line numbers refer to `origin/main` at `ff51073`. Lines on draft PR #65 at
`e13f6da` are marked `pr:`. PayPal API facts cite the official OpenAPI specs
(`github.com/paypal/paypal-rest-api-specifications`, `openapi/`, read 2026-12-20): `payments_payment_v2.json`,
`checkout_orders_v2.json`, `customer_disputes_v1.json`, `notifications_webhooks_v1.json`.

## Why this design

Five drafts built money state from PayPal **events** and let a person decide the hard cases. Two more drafts moved to
the industry-standard sync model (the owner's direction, 2026-12-20: follow the industry standard in every aspect):
an event is only a trigger, and the provider's object is the source of truth (`docs.stripe.com/webhooks`,
`docs.stripe.com/checkout/fulfillment`). Their reviews accepted the model but kept finding the same root defect:

**main has no single record of a payment's money.** Refunds and chargebacks are booked by separate paths
(`refunds.ts:165-191`, `refunds.ts:246-270`), each with its own limit (`refunds.ts:178`, `refunds.ts:182`,
`refunds.ts:267`). Their sum is only checked by `conflicting()`, which alerts and does not refuse (`refunds.ts:84-86`,
`refunds.ts:143`). So a refund and a dispute settlement that are the same money can both be booked, a refund of 70
and a dispute loss of 80 can both pass on a payment of 100, and a dispute outcome that changes after closing cannot be
corrected (`refunds.ts:255`).

The standard answer is one aggregate per charge. Stripe's charge carries `amount_refunded`, `refunded` and `disputed`,
with refunds and disputes as their own objects (`docs.stripe.com/api/charges/object`). This design gives each PayPal
capture one **ledger** record that mirrors what PayPal reports, and derives every booked amount from it with one
function. Bookings become deltas against that projection.

SUMIT keeps main's paths unchanged (I4). Its phase 2 adopts the same ledger once its read APIs are verified.

## What PayPal provides

**Schema contract** (defined in the specs; every field below is optional in responses unless noted):

| Need | Provider fact |
| --- | --- |
| Refunds of a sale | An order read has `purchase_units[].payments.refunds[]` next to `captures[]` (`checkout_orders_v2.json`, `payment_collection`; up to 32,767 items). No endpoint lists refunds by capture. |
| A refund's state | `GET /v2/payments/refunds/{refund_id}`; `status`: `CANCELLED`, `FAILED`, `PENDING`, `COMPLETED`. |
| Refunded so far, as of one refund | `seller_payable_breakdown.total_refunded_amount` (spec example: refunds of 20 then 30 give 50 on the second). Used only as a hint (R2). |
| Our id on a refund | The refund request accepts `invoice_id` and `custom_id`, at most 127 characters each; the refund object defines both. |
| A capture's state | `GET /v2/payments/captures/{capture_id}`; `status`: `COMPLETED`, `DECLINED`, `PARTIALLY_REFUNDED`, `PENDING`, `REFUNDED`, `FAILED`; `status_details.reason`. |
| Disputes | `GET /v1/customer/disputes` with `disputed_transaction_id`, or with `update_time_after`/`update_time_before` (within 180 days); at most 50 per page; pagination by `next_page_token` (deprecated) or the response's links. Details by `GET /v1/customer/disputes/{dispute_id}`. |
| A dispute's state and money | `status` (`OPEN`, `WAITING_FOR_BUYER_RESPONSE`, `WAITING_FOR_SELLER_RESPONSE`, `UNDER_REVIEW`, `RESOLVED`, `OTHER`); `dispute_amount`; `disputed_transactions[]` (up to 1,000) with `seller_transaction_id`; `dispute_outcome.outcome_code` (`RESOLVED_BUYER_FAVOUR`, `RESOLVED_SELLER_FAVOUR`, `RESOLVED_WITH_PAYOUT`, `CANCELED_BY_BUYER`, `NONE`; `ACCEPTED`, `DENIED` deprecated); `fund_movements[]` (up to 50) with `party`, `type` (`DEBIT`/`CREDIT`), `amount`, `reason` (`DISPUTE_SETTLEMENT`, `DISPUTE_FEE`, `CHARGEBACK_FEE`, `REVERSED_TRANSACTION_FEE`). The deprecated `money_movements[]` names the party `affected_party`. |
| Past webhook events | `GET /v1/notifications/webhooks-events` by `start_time`/`end_time`, `transaction_id` or `event_type`; paginated; default page size 10. |
| Refund events | `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.REFUND.PENDING`, `PAYMENT.REFUND.FAILED`, `PAYMENT.CAPTURE.REVERSED` (`developer.paypal.com/api/rest/webhooks/event-names/`). |

**Documentation, not schema:** the same `PayPal-Request-Id` returns the original request's latest status for as long
as PayPal keeps the key, with no fixed window (`developer.paypal.com/api/rest/reference/idempotency/`). PayPal retries a
non-2xx webhook delivery up to 25 times over 3 days (`developer.paypal.com/api/rest/webhooks/`).

**Response examples only:** a refund's `links` include `rel: "up"` to its capture.

Stripe's documents support the pattern used here. They are not evidence of PayPal's consistency; those questions are
listed below.

### Not verified: measured in the sandbox before release

Each item states what the code does until it is measured. An answer that differs changes this document first.

- **U1.** How a dispute settled by a merchant refund appears: as a capture refund, as a `DISPUTE_SETTLEMENT` debit, or
  both. Until measured: R3's overlap rule.
- **U2.** How long an order stays readable; how far back the webhook-events list reaches; how long after the sale
  PayPal allows refunds and disputes (the **exposure window**). Until measured: 180 days for the exposure window (R5).
- **U3.** That `invoice_id` comes back on the refund read and on refund webhooks. Until measured: attribution also
  uses the refund id in our response (R4).
- **U4.** What `PAYMENT.CAPTURE.REVERSED` carries, which id `PAYMENT.CAPTURE.REFUNDED` carries, and whether a dispute
  always accompanies a reversal. Until measured: both events only trigger a capture sync (R1).
- **U5.** How long PayPal keeps a refund's `PayPal-Request-Id`. Until measured: we never repeat a refund POST (R4).
- **U6.** That every refund carries the `up` link, and that `seller_transaction_id` is the capture id. Until measured:
  data that cannot be tied to a capture of ours is kept as unmatched (R1) and alerts.
- **U7.** That a resolved dispute with money taken always lists its fund movements. Until measured: missing movements
  hold the dispute as unresolved (R3), never as a win.
- **U8.** That an order read lists all refunds of its capture, and in what order `total_refunded_amount` accumulates.
  Until measured: R2's completeness check uses the capture status, not the cumulative field.

## Invariants

A test that breaks one of these blocks the release.

- **I1. Money that PayPal reports is never lost.** A webhook is acknowledged only after its trigger is durable: the
  sync committed, or a sync task for the named provider object was committed (R1). Every non-final object and every
  capture inside the exposure window is re-read by the sweep (R5).
- **I2. One owner per provider id.** A PayPal refund id and a dispute id each appear once, in one capture's ledger.
  Attribution between a refund and one of our instructions is one-to-one, enforced in both directions (R4).
- **I3. No credits after a known full reversal.** Before a `fulfil` for a PayPal payment runs, it reads the capture's
  ledger. It is blocked when the projection is fully reversed **or** the last capture status PayPal reported is
  `REFUNDED` and is not yet explained (R6). A reversal that happens at PayPal after delivery is recovered through main's
  `reversed` effect.
- **I4. SUMIT and subscriptions behave exactly as on main.** Phase 1 is rebuilt from main. PR #65 contributes PayPal
  adapter code and its capture step (R7); none of its other core changes (`decide.ts`, `orders.ts`, `resume.ts`,
  `worker.ts`, the read-freshness check) are carried over. Ledgers exist only for providers that declare
  `capabilities.providerSync`.

## Scope of phase 1

- PayPal sells `credit_pack` orders only, with `intent: CAPTURE`. Subscriptions stay on SUMIT.
- `createPayments` refuses a PayPal account unless `refunds.reversed` and webhook verification (`webhookId`) are
  configured.
- One merchant and environment per `ProviderAccount`. One capture per order; a second capture is an anomaly.

## The rules

### R1. Triggers and sync tasks

The webhook handler verifies the signature on the raw body and maps the event to the provider object it names
(refund, capture, dispute or order). It then commits a **sync task** `{ account, kind, providerId, nextCheckAtMs }`,
keyed by account, kind and provider id, and runs that sync at once. It acknowledges when the task is committed, whether
the immediate sync succeeded or not: the task is durable and the sweep retries it (R5). If even the task cannot be
committed, it returns non-2xx and PayPal redelivers.

| Event | Sync |
| --- | --- |
| `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `.PENDING`, `.DENIED`, `.DECLINED` | the checkout's order (main's settle path, plus R7) |
| `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.REFUND.*`, `PAYMENT.CAPTURE.REVERSED` | the capture (R2) |
| `CUSTOMER.DISPUTE.CREATED`, `.UPDATED`, `.RESOLVED` | the dispute, then its capture (R3, R2) |

A sync whose capture we cannot map yet keeps its task as **unmatched**: it alerts once, and the sweep retries it until
the capture maps (for example after the checkout settles) or the exposure window ends. Data that certainly belongs to
another merchant (a verified event for another account) is rejected and writes nothing.

A task is removed only in the commit that observes its object in a final state: a terminal refund or capture status,
or a dispute that is resolved and past its appeal check (R3).

### R2. The ledger and the capture sync

Each PayPal capture has one ledger record, keyed by `paymentKey`, with the capture's provider data:

```ts
{
  type: 'captureLedger', id: paymentKey, version,
  capture: { amountMinor, currency, status, statusSeenAtMs },
  refunds:  { [refundId]: { status, amountMinor, currency, createTimeMs, invoiceId?, instructionId? } },
  disputes: { [disputeId]: { status, outcome?, amountMinor, currency, settlementMinor?, createTimeMs, resolvedSeenAtMs? } },
  notes:    { [noteId]: OperatorNote },          // R8
  booked:   { refundedMinor, chargedBackMinor, disputedMinor },   // what the fact holds, by projection version
}
```

**Capture sync.** It reads the capture. If the capture status is `PARTIALLY_REFUNDED` or `REFUNDED`, or a refund
event named a refund the ledger lacks, it reads the order and merges every refund row by id, reading each new or
non-final refund by id. It merges disputes by `disputed_transaction_id`. Then, in one commit with the version check, it
writes the ledger and applies the projection delta (R6).

**Merging is by provider id, and monotonic.** A refund moves only from `PENDING` to a terminal status. A terminal
refund that later reads differently (another status, amount or currency) is an anomaly; the ledger keeps the first
terminal value. A capture status is replaced by a newer read; `statusSeenAtMs` records the read time, and an older read
never overwrites a newer one.

**Completeness.** The ledger is **complete** when its completed refunds explain the capture status: zero for
`COMPLETED`, more than zero and less than the amount for `PARTIALLY_REFUNDED`, the full amount for `REFUNDED`. An
incomplete ledger after the order read is an anomaly (U8). `total_refunded_amount` on a refund only triggers an order
read when it exceeds the ledger's total.

### R3. Disputes in the ledger

A dispute is stored under the one capture named by its single `disputed_transactions[].seller_transaction_id` (U6). A
dispute over several transactions is an anomaly.

Each dispute entry records `status`, `outcome`, `amountMinor` (from `dispute_amount`), and `settlementMinor`: the sum
of `fund_movements` with `party: SELLER`, `type: DEBIT`, `reason: DISPUTE_SETTLEMENT`, minus matching `CREDIT`s, in the
payment's currency. `money_movements` is read only when `fund_movements` is absent, mapping `affected_party` to
`party`. Fees are not principal.

The projection (R6) reads a dispute as:

| Dispute data | Exposure | Loss |
| --- | --- | --- |
| not `RESOLVED` | `amountMinor` | 0 |
| `RESOLVED`, `RESOLVED_SELLER_FAVOUR` or `CANCELED_BY_BUYER`, no settlement debit | 0 | 0 |
| `RESOLVED`, `RESOLVED_BUYER_FAVOUR`, settlement `S > 0`, `S ≤ amountMinor`, movements present | 0 | `S`, unless the overlap rule holds it |
| anything else (`RESOLVED_WITH_PAYOUT`, `NONE`, deprecated or missing outcome, missing or contradictory movements, negative net, another currency, `S` above `amountMinor`) | `amountMinor` | 0, and an anomaly |

A dispute first seen already `RESOLVED` follows the same table; it needs no prior open record.

**Overlap (U1).** A settlement `S` might be money that a refund on the same capture already returned. The rule is
evaluated on the whole ledger every time it changes, so it does not depend on which arrived first: if the ledger has
any completed refund created after the dispute's `createTimeMs`, the dispute's loss is **held**. A held loss counts as
exposure of `S`, adds no loss, and raises an anomaly until a person records how the money relates (R8) or U1 is
measured and replaces this rule.

**Changes after resolution.** A resolved dispute stays under its sync task for 90 days after `resolvedSeenAtMs`
(appeals; U2 may change the period). If its outcome or settlement changes, the projection changes. An increase in loss
is a normal delta. A decrease is an anomaly and books nothing, because main's `reversed` contract carries a cumulative
target and the apps do not restore credits (`reversals.ts:114-131`).

### R4. Our refunds and attribution

**Our refund call.** `paypal.refund` follows main's instruction lifecycle (`requestRefund`, `claimRefund`). The call
carries `PayPal-Request-Id` derived from the instruction id and `invoice_id` = a short deterministic reference of the
instruction (at most 127 characters). It is sent **once**. A lost or unclear response is never retried as a POST (U5):
the instruction becomes `unknown`, a capture sync task is written, and the capture sync finds the refund by
`invoice_id` (U3) or by the refund id when a response named it.

**Attribution** links one ledger refund to one instruction, in the ledger commit: the refund entry gets
`instructionId`, the instruction gets `providerRefundId`. Each side refuses a second link, so a refund is ours at most
once and an instruction has at most one refund. Attribution checks account, capture, currency and amount; a mismatch is
an anomaly.

- An attributed `PENDING` refund keeps the instruction `sent` and its reservation in place.
- An attributed `COMPLETED` refund moves the instruction to `proven` and releases the reservation. The money comes from
  the ledger projection, not from the instruction, so it is counted once.
- An attributed `FAILED` or `CANCELLED` refund moves the instruction to `failed` and releases the reservation.
- An `unknown` instruction with no refund found by the capture sync for 7 days becomes an anomaly. A person then
  decides from the dashboard (R8); nothing invents a failure.

**Available balance.** For a PayPal payment, a new refund request is allowed only up to
`capture − completed refunds − pending refunds (ours and external) − open exposure − outstanding reservations`, all
from the ledger and the fact, so a pending external refund is not ignored.

### R5. The sweep

- **Due tasks.** Every due sync task runs, including unmatched ones. Tasks back off as main's effects do.
- **Exposure window.** Every PayPal capture younger than the exposure window (U2; 180 days until measured) is re-synced
  weekly by capture read. A capture status that changed reveals refunds even when their webhooks and the event history
  are gone.
- **Backfill.** Daily, per account, the sweep lists webhook events and disputes updated since a stored cursor minus
  one day of overlap, in bounded time windows that stay within the APIs' limits, following every page, and syncs every
  object named. The cursor advances only after its whole window succeeded. A cursor older than an API's reach is
  replaced by the exposure-window re-sync above, and alerts once.

### R6. Projection and delta

One pure function computes, from a ledger and its notes:
`refundedMinor` (completed refunds), `lossMinor` (dispute losses not held), `exposureMinor` (open or held disputes),
`pendingMinor` (pending refunds), and `fullyReversed`.

It enforces one ceiling: `refundedMinor + lossMinor ≤ capture amount`. Beyond it, the projection books up to the
ceiling, holds the rest, and raises an anomaly.

**Delta booking.** In the ledger commit, the sync compares the projection with `ledger.booked` and writes the payment
fact with the new `refundedMinor`, `chargedBackMinor` (= `lossMinor`) and `disputedMinor` (= `exposureMinor`), each at
most once per commit. An increase in `refundedMinor + chargedBackMinor` writes one `reversed` effect keyed
`reversed:<paymentKey>:<ledger version>`, with the new cumulative target, through main's contract
(`reversals.ts:114-131`). `mayHaveDelivered` and `hasHandler` are evaluated on the staged fact as main does
(`apply-reversal.ts:9-17`, `refunds.ts:135-141`). A full reversal closes an undelivered hold as main does
(`apply-reversal.ts:52-57`). A decrease is an anomaly (R3).

**The sale commit.** When the read that records a payment already has refunds or disputes, the decision commit also
writes the ledger and the projected fact: the decision creates the fact at version 1 with the projected balances
merged in, so the record is written once. The ledger is one record, so the commit stays far below Firestore's limit; a
ledger past 200 refunds or disputes is an anomaly.

**Before fulfilment (I3).** For a PayPal payment, `runEffect`'s `fulfil` branch reads the ledger next to the fact
(`runtime.ts:109-118`). It returns `blocked` when the projection is fully reversed, or when the capture status is
`REFUNDED` and the ledger is incomplete. A stale read that recorded the sale cannot deliver past a newer `REFUNDED`
status, because the check runs at delivery time against the newest status seen.

### R7. The capture step

main's provider interface has no capture step (`provider.ts:15-33`). Phase 1 brings PR #65's optional
`prepareCapture` and `captureApproved` (`pr:capture.ts:12-40`, `pr:paypal/core-provider.ts:40-51`) into the rebuild, as
the one core change outside the ledger: a durable `attempt` record before the POST, a check that the checkout is still
live and uncaptured, no concurrent second capture, and an observation after any answer, including a lost one. Providers
without `prepareCapture` (SUMIT) are untouched. If `prepareCapture` sees money already on the order, it does not
capture, and the observation records it.

### R8. Operator notes

A person never books PayPal money with a separate tool: main's `recordExternalRefund` and `recordChargeback` refuse
PayPal payments. Instead, a person adds a **note** to the ledger, with evidence, and the projection reads it:

- `overlap`: dispute `D`'s settlement is (or is not) the money of refunds `[R…]`. The projection then counts it once.
- `settle-unknown`: our `unknown` instruction failed or succeeded as refund `R`, from the dashboard.
- `accept-anomaly`: a terminal value or a decrease is confirmed as PayPal's final state.

Notes are versioned, never edited, and each names its evidence. Each anomaly row in `attention.ts` shows only the notes
that fit it.

## What changes in code

| Area | Change |
| --- | --- |
| `records.ts` | `ProviderCapabilities` with `providerSync`; `captureLedger`, `syncTask`, `syncCursor` records |
| new `ledger.ts` | merge rules, the projection, delta booking over the staged commit, operator notes |
| `refunds.ts` | attribution in both directions; the PayPal available balance; manual booking tools refuse PayPal payments |
| `runtime.ts` | the ledger read in `fulfil`; `sync` per object kind; the sweep, exposure re-sync and backfill; refusal of a PayPal account without `refunds.reversed` or webhooks |
| `capture.ts`, `provider.ts` | PR #65's optional capture step (R7) |
| `attention.ts` | anomalies with their notes |
| storage adapters and conformance | the new records; queries for due tasks and for captures inside the exposure window |
| `payments-paypal` | event-to-task mapping; capture, order, refund, dispute and event-list reads with pagination; `invoice_id` on refunds |
| `decide.ts`, `orders.ts`, `resume.ts`, `worker.ts` | main's versions |

## Regression tests

P0 tests block the code review. P1 tests block the release.

| Priority | Test |
| --- | --- |
| P0 | Refund events in every order and with replays, ours and external, pending to completed and to failed: one ledger entry per refund id, one release per instruction, cumulative recovery equal to the completed total. |
| P0 | Our refund with a lost response: no second POST; the capture sync attributes it by `invoice_id`; a pending attribution keeps the reservation. |
| P0 | Payment 100: refund 70 then dispute loss 80, and the reverse order: the projection books at most 100 and raises an anomaly. |
| P0 | Payment 100: refund 40 after a dispute opened, settlement 40, in every arrival order, including the refund becoming visible only after the settlement: one 40 booked, the other held as overlap. |
| P0 | A dispute first seen `RESOLVED`; a resolved dispute whose loss later grows; one whose loss later shrinks (anomaly, nothing booked). |
| P0 | A stale read records the sale after a newer read saw `REFUNDED` without rows: `fulfil` is blocked. |
| P0 | A refund event for a capture not yet mapped: acknowledged with an unmatched task, synced once the checkout settles. |
| P0 | Available balance counts a pending external refund. |
| P0 | Phase 1 built from main: all main suites pass unchanged, including subscriptions with `order_unexpected` and alert cleanup; no ledger for SUMIT. |
| P1 | The sweep finds a refund whose webhook and event history are gone, through the exposure-window re-sync. |
| P1 | Backfill across pages and windows; the cursor advances only after a whole window. |
| P1 | Every anomaly kind and every operator note. |

## Process

1. The owner approves this document.
2. **Phase 1, PayPal,** built from main: Codex writes, Claude reviews, Codex runs an independent review. The gates are
   `pnpm test` and the conformance suite.
3. **Sandbox run by the owner** (`docs/paypal-core.md`): a sale, our refund, a dashboard refund, a failed refund, a lost
   refund response, a dispute won, a dispute lost, a dispute settled by our refund, and a reversal. It records the
   payloads and answers U1-U8.
4. Release, then Story Creator enables PayPal.
5. **Phase 2, SUMIT,** onto the same ledger once SUMIT's webhooks and read APIs are verified, and only for an app whose
   plan includes webhooks.

## Separate from this document: the customer agreement

Following the industry standard also covers the terms with the buyer. Today the terms say only that purchased credits
are non-refundable except as required by law. They say nothing about disputes and chargebacks, the unused balance on
refund or account closure, or the statutory cancellation right for distance sales. Those changes need a lawyer's
review and are tracked apart from this document. This design books what PayPal reports and recovers credits through
the app's `reversed` handler; how much the app recovers is that policy's decision.

## Documentation that ships with the code

- `packages/payments/README.md`: `providerSync`, the ledger, projection and delta, sync tasks, anomalies and notes.
- `docs/paypal-core.md`: the event-to-sync table, the sweep, the anomaly and note guide, and the sandbox checklist with
  U1-U8.
- `packages/payments-paypal/README.md`: scope, required webhook events, `invoice_id`, requirements.
- Changesets name every behaviour change and state that SUMIT and subscriptions keep main's behaviour.
