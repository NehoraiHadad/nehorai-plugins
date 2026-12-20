# PayPal phase 1: automatic up to delivery, the owner decides everything after

Status: **proposed, not implemented.** The owner approves this document before phase 1 is built. PayPal stays off in
every app until the owner signs off the sandbox run.

Paths are relative to `packages/payments/src/core/` unless they start with `paypal/`
(`packages/payments-paypal/src/`). Line numbers refer to `origin/main` at `ff51073`. Lines on draft PR #65 at
`e13f6da` are marked `pr:`. Story Creator paths are marked `sc:` (its `origin/main`).

## Decision

On 2026-12-20 the owner decided: while there are no users, **money that moves after the sale is handled by hand**, the
way small merchants do it from the provider's dashboard. Eight design rounds on automating it did not converge; that
design is kept in `paypal-money-ledger-deferred.md` for later, to be built test-first.

- **Automatic:** the buyer pays with PayPal, the payment is verified, the credits are delivered. As with SUMIT.
- **By hand, by the owner:** refunds, disputes, reversals and anything else PayPal reports after the sale. The system
  records the event, never loses it, alerts the owner, and changes no money on its own.

This is the process Story Creator already runs for SUMIT. Its payment desk (`/admin/payment-holds`) records a refund
made at SUMIT through `payments.refunds.recordExternalRefund`, and the core's `reversed` handler then takes back the
unused credits (`sc:src/lib/billing/payments-core/payment-desk.ts:1-8`,
`sc:src/lib/billing/payments-core/credit-pack-reversal.ts`).

**When to revisit.** Automation (the deferred design, test-first) starts when any of these happens: a few such cases in a
month; a case that was hard to handle by hand; or before PayPal is promoted to buyers outside Israel.

## Scope of phase 1

- PayPal sells `credit_pack` orders only, with `intent: CAPTURE`. Subscriptions stay on SUMIT.
- **No refunds from our side through PayPal's API.** The owner refunds in the PayPal dashboard. This is enforced in
  core, not only by hiding a button: for accounts whose provider declares `capabilities.manualOnly` (PayPal), main's
  `requestRefund` and `claimRefund` refuse (`refunds.ts:193-210`), and `attention.ts` offers neither. So
  `reservedMinor` stays 0 on a PayPal payment and `recordExternalRefund`'s reservation check never blocks the desk
  (`refunds.ts:259-264`). SUMIT declares nothing and keeps both.
- `createPayments` refuses a PayPal account unless webhook verification (`webhookId`) and `refunds.reversed` are
  configured: webhooks are how the owner hears of money after the sale, and `reversed` is how credits come back.
- One merchant and environment per `ProviderAccount`.

## Invariants

A test that breaks one of these blocks the release.

- **I1. No PayPal event about money after the sale is lost.** A verified event is acknowledged only after it is stored
  and its alert is queued, in one commit (R2).
- **I2. Nothing after the sale changes money automatically.** No code path books a refund, dispute or reversal for a
  PayPal payment, or takes credits back, without the owner's action in the payment desk.
- **I3. SUMIT and subscriptions behave exactly as on main.** Phase 1 is built from main. From PR #65 it takes only the
  PayPal adapter and the capture step it needs (R1); none of PR #65's other core changes (its `decide.ts`, `orders.ts`,
  `resume.ts`, `worker.ts`, refund status on the checkout, `reconcile-refunds.ts`, `disputes.ts`,
  `reversal-record.ts`, the read-freshness change, PR #65's webhook routing and refund code) are carried over. Every new
  path is selected by the provider of the record's own account, never globally. The only change to main's
  `decide.ts` is the `manualOnly` completeness exception of R1 ("The watch ends"); with no `manualOnly` account it
  computes exactly what main computes.

## R1. The sale

As on main: the checkout, main's decision with its overlap rules (`decide.ts`), the `fulfil` effect and its guard
(`runtime.ts:108-118`).

PayPal needs one step SUMIT does not: after the buyer approves, the merchant **captures** the order. main's provider
interface has no capture step (`provider.ts:15-33`), so phase 1 brings it from PR #65 as an optional provider hook,
used only by providers that implement it:

- `prepareCapture` and `captureApproved` (`pr:capture.ts:12-60`, `pr:paypal/core-provider.ts:40-51`). `prepareCapture`
  reads the order to decide whether to capture; that read's money-returned evidence is not dropped: `prepareCapture`
  returns it with its answer, and `captureApproved` stores it as `providerEvent` records of source `read`, with their
  alerts, before it continues or returns. Then: a durable `attempt` record before the POST, a check that the checkout is still live and uncaptured, no second concurrent
  capture, and a read of the order after any answer, including a lost one.
- What the capture depends on: the PayPal order id stored on the checkout page (`pr:checkout.ts:120,154`, absent on
  main's `records.ts:119`), the reference and account check on the order, and the pending-capture handling in the read
  path (`pr:runtime.ts:186-191`).
- `cancel` refuses to close a checkout while a capture attempt is sent and unanswered (`pr:runtime.ts:324-334`), so a
  capture whose answer was lost is settled by the next read rather than cancelled under it.
- **Routing by account.** main reads, opens pages and sweeps with one provider (`runtime.ts:174,270,315`,
  `checkout-sweep.ts:21-36`). Phase 1 brings PR #65's provider registry (`pr:registry.ts:6-27`,
  `pr:checkout-sweep.ts:36`) so each checkout is read, opened and swept by the provider of its own account. The page's
  order id, the capture attempt and the cancel refusal apply only to providers that implement `prepareCapture`.
- **A capture attempt that never answers.** If a worker stops after committing the `sent` attempt, or the answer is lost
  (`unknown`, `pr:capture.ts:34-38`), or PayPal answered `succeeded` but no read shows the capture yet, the attempt
  blocks an empty read and cancel (`pr:capture.ts:44-48`, `pr:runtime.ts:186-187,324-334`). After 15 minutes in `sent`,
  `succeeded` without a read that shows it, or
  `unknown` without a read that shows the capture, it raises an alert. A paused worker must not be able to capture after
  the owner decides, so:
  - the worker re-reads the attempt and the clock immediately before the POST, and sends only if the attempt is still
    `sent` and less than 60 seconds have passed since `sentAtMs`; the POST has a client timeout of 60 seconds;
  - the desk's *not captured* never cancels the checkout and never allows a new capture of it. It marks the attempt
    `failed` with `cause: 'owner'`, distinct from a failure PayPal answered; `cancel` keeps refusing while an attempt
    failed by owner exists, so the checkout reaches only the scheduled close as unpaid. For such a checkout the late
    watch (1, 3 and 7 days) is counted from the later of expiry and the owner's decision, so a decision taken after
    the normal watch still gets its 7 days of reads. It is offered only after a
    fresh order read shows no capture, and it records the owner's note. A read that finds no capture is then complete
    again (`pr:capture.ts:44-48`, `pr:runtime.ts:186-187` treat an empty read as incomplete while an attempt is `sent`,
    `unknown` or `succeeded`, and complete once it is `failed`), so the checkout follows main's schedule: it closes as unpaid after expiry, and the late watch
    reads it at 1, 3 and 7 days after the start defined above. `checkout-schedule.ts` (`:27-29` `nextCheck`, `:61-65`
    `watchEnd`) counts from expiry today; for a checkout with an attempt failed by the owner it counts from
    `max(expiresAtMs, ownerDecidedAtMs)` instead. Nothing else in the schedule changes. A paused worker's
    capture that still lands is found by those reads and decided by main's rules (`decide.ts:242-254`): delivered when it
    is certainly the order's only payment, otherwise held for the owner. *Captured* triggers a read to record it.
    Nothing is re-sent automatically.
  The capture POST keeps PR #65's fixed `PayPal-Request-Id`, derived from the account, the operation and the order id
  (`pr:paypal/core-provider.ts:20-21,45-46`).

**No delivery once PayPal reported money going back.** Evidence is kept durably wherever it is seen, and checked where
the credits are written:

- **Every order read keeps its evidence.** For accounts whose provider declares `capabilities.manualOnly`, the PayPal
  observation also returns the money-returned evidence it saw: refund rows of any status, or a capture status of
  `PARTIALLY_REFUNDED` or `REFUNDED`. Refund rows live on the purchase unit and the capture list may be empty
  (`checkout_orders_v2.json:12473-12506`), so evidence is keyed by **account and order id** (plus the evidence
  digest), naming the capture when one is identified; every check below looks up evidence by order, never by capture
  alone. The adapter extracts evidence from the raw order before it judges anything, so a read it reports as
  `unreadable` or with no usable capture (`pr:paypal/core-order.ts:20-22`) still returns its evidence, and
  `confirmCapture` stores it and refuses the grant. A capture that is still `PENDING` is not evidence of money going back; it is an
  unfinished payment, reported `unsure` and decided by main as any unclear payment. `applyObservation`
  (`runtime.ts:180-204`) stores one `providerEvent` of source `read` per order and evidence digest, with its alert. The specs do not promise that a later
  read shows the same rows (`checkout_orders_v2.json:12490-12507`), so the evidence is stored the first time it is seen,
  including on the read that records the sale. SUMIT returns no such evidence, and its commits are unchanged.
  The evidence is written first, in its own commit, independent of the read's mark (so a mark closed meanwhile never
  makes it fail), before the checkout decision: one idempotent `providerEvent` per
  digest, retried in process with the same observation, and a `false` (conflict) re-reads the record as R2 does. Only
  when it is stored does the read go on to the decision; if it cannot be stored, the read throws and decides nothing,
  so no sale is recorded from it.
  **A read in flight blocks grants.** Every PayPal order read (sweep, `prepareCapture`, `confirmCapture`) first commits
  a `readMark` record keyed by order id and read id, and only then calls PayPal. The mark is removed in the commit
  that stores the read's evidence, or, for a read with no evidence, in a commit right after the read. When the
  evidence commit returns `false` because the same evidence (same digest) is already stored, the read re-reads it,
  and then removes its own mark in a separate commit, with no second alert. The grant
  transaction (`addPaymentCredits`) does not grant while any mark for the order is open: it returns *retry later*,
  which saves no refusal, and the effect is retried by main's effect schedule. Only stored evidence or an R2 event
  causes a saved refusal. A mark left open by a read that died
  or could not store its evidence keeps the grant blocked; after 15 minutes it raises an alert. The owner may close it on the desk after checking the
  order in the PayPal dashboard, but closing a stuck mark never re-enables automatic delivery: the payment's pending
  `fulfil` is converted into a hold (`blocked`, reason `read_mark_closed`), and the owner releases it with *fulfilled*
  (which re-reads, as above) or dismisses it. A worker that wakes after its mark was closed still stores any evidence
  it holds. If the
  mark itself cannot be committed, the read does not happen.

- **On that read.** A capture that PayPal reports `REFUNDED` or `PARTIALLY_REFUNDED`, or with any refund rows, is
  reported by the PayPal observation as `shown: 'unsure'` (main judges it `undecided`, `decide.ts:67-68`), never as
  `succeeded`. PR #65's adapter reports `succeeded` for a refund with matching details
  (`pr:paypal/core-order.ts:43-55`); that mapping is replaced.
- **Before delivery, at PayPal itself.** A read that began before the refund can still finish later and win the sale
  (`decide.ts:94-103,185-190`), and a refund's webhook can arrive after delivery is attempted. So, following the
  standard "retrieve, then fulfil" (`docs.stripe.com/checkout/fulfillment`), Story Creator's credit-pack `fulfil`
  handler confirms the payment with PayPal before a **new** grant:
  - It first does what it does today inside its transaction: an answer already saved for this attempt, or a purchase
    already delivered, is returned as it was (`sc:src/lib/billing/payments-core/credit-pack-fulfil.ts:137-145`). A
    retry of a grant that already happened therefore stays delivered, and later recovery still applies.
  - Only for a new grant, before its transaction, it calls `paypal.confirmCapture(paymentKey)`: a fresh read of the
    **order** (`GET /v2/checkout/orders/{id}`; the check covers every refund row the response contains, of any status
    including `PENDING`, without assuming the list is complete; a capture status alone may not yet reflect a pending refund, `payments_payment_v2.json:4277-4300`) plus a
    look-up of any `providerEvent` (R2) of a refund, dispute or reversal naming that capture or that order. When the read shows
    money-returned evidence (as defined above), it first stores that evidence durably as a `providerEvent`
    of source `read` (keyed by account, order id and evidence digest, like every read's evidence, with its alert), so it is never lost even without a
    webhook. If such evidence or such an event exists, the grant is refused through the
    handler's existing refusal path with reason `provider_money_returned`, and the core holds the payment for the owner
    (`runtime.ts:113-127,150`; `delivery.ts:29-43` holds it as `blocked` and alerts). If PayPal cannot be read, the
    handler throws, and the effect retries later as main's effects do. A capture that reads `PENDING` (not evidence) also
    makes the handler throw, so the grant waits until PayPal completes it.
  - `confirmCapture` grants only on positive, current proof: the read must show the same capture id, `COMPLETED`, for
    this account and order, with the amount and currency of the payment. A read that shows the capture `DECLINED` or
    `FAILED`, or does not show it at all, refuses the grant into a hold for the owner; a historical `fact.succeeded`
    does not override it.
  - For `manualOnly` accounts the grant also requires `fact.succeeded`. A payment held while `PENDING` is stored with
    `succeeded: false`, and the desk's *fulfilled* on such a hold first runs a read of the order: only when that read
    records the capture as `succeeded` on the fact (through `applyObservation`, `runtime.ts:185-193`) is the hold
    released for delivery; otherwise the desk refuses and the payment stays held. So a delivered PayPal payment always
    has `succeeded: true`, and the desk can book a refund or loss on it (`refunds.ts:127`).
  - The transaction that actually writes the credits (`addPaymentCredits`,
    `sc:src/lib/billing/payments-core/credit-pack-fulfil.ts:248-275`, whose guard today checks only the booked reversal
    amount) also reads the `providerEvent` records for this order or its capture, and refuses the grant if any refund, dispute,
    reversal or read evidence exists. The earlier decision transaction is not enough, because an event can be stored
    between the two.
  - Grant and refusal exclude each other per attempt. The refusal is saved in a transaction that first re-reads the
    purchase and the saved answer: if the credits were granted meanwhile, it returns `delivered` and saves no refusal.
    The grant transaction refuses if a refusal is already saved for the attempt. So of two workers on one attempt,
    the core can only record the outcome that actually happened, and `mayHaveDelivered` stays true for a granted pack
    (`apply-reversal.ts:9-12`).
  - A refund at PayPal that no read or webhook has reported yet when the grant commits is the remaining standard
    window: the credits are delivered, and the owner's desk booking takes them back through `reversed`.

**Finishing such a held payment.** It has no credits delivered. Main records a payment seen only as `unsure` with
`succeeded: false` (`decide.ts:161-166`), so the core and the desk refuse to book a refund on it (`refunds.ts:118-127`,
`sc:payment-desk.ts:87-98`), and none is needed: the owner checks the dashboard, refunds any remainder there so the
buyer has all the money back, and dismisses the hold (`resolveHold({ paymentKey, action: 'dismissed', by, note })`, `runtime.ts:350-357`, which `available()` allows
because nothing is booked, `holds.ts:14-16`). The core's books then show an undelivered, unbooked payment; with no
credits involved that is the accepted phase-1 gap. The owner decides it in the payment desk like any held payment.

**The watch ends.** A read whose capture carries money-returned evidence reports `unsure`, and main counts any `unsure`
payment as incomplete and keeps reading daily (`decide.ts:121,134`, `checkout-schedule.ts:46-50,60-65`); there is no
`settled` value in `Shown` (`records.ts:71`), and a dismissal does not stop the reads (`runtime.ts:382-385`). So, for
`manualOnly` accounts only, `decideCheckout` takes the set of payments whose every stored evidence the owner has
handled, by a desk booking, *mark handled* or a resolved hold, and leaves them out of both completeness checks
(`decide.ts:134`, the `unsure` test, and `decide.ts:275`), while their recorded decision stays as it was. The PayPal
adapter, for its part, does not set `complete: false` because of money-returned evidence
(`pr:paypal/core-order.ts:46-52` does); the evidence travels as evidence (above), and the adapter sets
`complete: false` only for its other reasons, which still count. This covers a payment held and dismissed and a payment delivered and later
refunded alike. The checkout then follows main's schedule, the late watch at 1, 3 and 7 days, and stops. New evidence
on a later read is still stored and alerted first, and makes the payment count again until it is handled.

## R2. Events after the sale

The webhook handler verifies the signature on the raw body (`pr:docs/paypal-core.md`). PR #65's routing after
verification is replaced: it answers `ignored` with a 2xx on a body it cannot parse or an event it does not map
(`pr:paypal/core-webhook.ts:28-38,117`), which would acknowledge evidence without keeping it. The webhook subscription
and the operator guide list every event below, including `PAYMENT.REFUND.PENDING` and `CUSTOMER.DISPUTE.UPDATED`.

| Event | Meaning for the owner |
| --- | --- |
| `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.REFUND.PENDING`, `PAYMENT.REFUND.FAILED` | a refund on one of our captures |
| `PAYMENT.CAPTURE.REVERSED` | PayPal took money back |
| `CUSTOMER.DISPUTE.CREATED`, `.UPDATED`, `.RESOLVED` | a buyer dispute and its outcome |
| any other verified event type that is not a sale event | stored the same way, as `other` |

For every verified event that is not a sale event, whether or not its fields parse, the handler does exactly this, in
one `storage.commit`:

1. Writes a `providerEvent` record keyed `paypal:<merchant>:<event id>`, or `paypal:<merchant>:body:<sha-256 of the
   verified raw body>` when the event id cannot be read, with the event type, the PayPal ids it names
   (capture, refund, dispute, order), amount and currency when present, the PayPal time when present, and the local
   receive time. No raw payload, no buyer data.
2. Writes one `alert` effect for it, so the app's existing alert handler notifies the owner.

A field it cannot parse is stored as missing, never a reason to skip the event. Then it acknowledges. A replay of the same event id finds the record and writes nothing. If the commit fails or
returns `false` (a conflict), the handler re-reads the record: if it exists, it acknowledges; otherwise it returns
non-2xx and PayPal redelivers (up to 25 times over 3 days, `developer.paypal.com/api/rest/webhooks/`).
An event that fails verification, or names another merchant, is rejected and writes nothing.

The handler does not map the event to a payment, read PayPal, or book anything (I2). Mapping is the desk's job (R3),
where a failed lookup costs nothing.

## R3. The owner's desk

The payment desk gains a PayPal section:

- **Event list.** Every `providerEvent` that is not marked handled, newest first: type, PayPal ids, amount, time, and a
  link to the transaction in the PayPal dashboard. The desk looks up our payment by the capture id
  (`paymentKey(account, captureId)`, with the PayPal `ProviderAccount`, `records.ts:283-285`) and, when found, shows the order, the buyer and what the core holds
  for it.
- **Actions**, each recorded with who and when:
  - **A refund made at PayPal** (by the owner in the dashboard, or by the buyer's dispute): `recordExternalRefund` with
    the PayPal refund id as reference, as the desk does for SUMIT. The core's `reversed` handler takes back the unused
    credits.
  - **A dispute lost, or a reversal:** `recordChargeback(paymentKey, 'lost', proof)` with the PayPal dispute or
    reversal id as reference and the amount PayPal took. The same `reversed` handler takes back the credits.
  - **Mark handled**, with a note: for events that need no booking (a dispute won, a pending refund, a duplicate of an
    event already handled).
- Both booking actions are main's tools with main's idempotency (`refunds.ts:246-307`): the same reference cannot be
  booked twice in the same path. Main keys the two paths apart (`external:` and `chargeback:`,
  `refunds.ts:128-130,185,246-250`), so for `manualOnly` accounts `update()` also refuses, in the same commit, a
  reference already booked on the payment in the other path.

**One money ceiling on the desk, for PayPal only.** main checks refunds and chargebacks against separate limits and only
alerts when their sum exceeds the payment (`refunds.ts:84-86,142-145,165-188`). So a dispute settled by a refund the
owner already made could be booked twice and take credits twice (a refund of 30 and a loss of 30 on 100 take back 60,
`reversals.ts:45-47`, `sc:credit-reversal.ts:30-49,63-68`). The desk therefore:

- before **any** PayPal booking (a refund or a loss) on a payment that already has **any** booking, of either kind (a
  dispute loss and a reversal of the same money are both chargebacks with different ids), shows those bookings and
  requires the owner to choose: *this is additional money*, or *this is the same money as booking
  `B`* (then nothing is booked and the event is marked handled with `B` named);
- binds the owner's choice to what the owner saw: every PayPal desk booking carries the payment fact's version shown
  on the desk, and for accounts whose provider declares `capabilities.manualOnly` (PayPal only), main's `update()`
  refuses the booking if the fact's version changed since (`refunds.ts:109-147`). Any booking on the payment bumps that
  version, so of two concurrent desk actions only one commits; the other returns to the desk, which shows the new
  booking and asks again. This holds below the ceiling too;
- enforces the ceiling in the same place: for `manualOnly` accounts, `update()` also refuses a decision whose refunded
  plus charged-back total would exceed the payment. SUMIT declares nothing and keeps main's behaviour.

## R4. Daily check

Once a day, a job alerts the owner if any `providerEvent` is older than 3 days and not handled, so nothing waits
silently. It reads only our records.

## What changes in code

| Area | Change |
| --- | --- |
| `records.ts` | `providerEvent` record; the PayPal order id on the checkout page |
| `capture.ts`, `provider.ts`, `runtime.ts`, `checkout.ts` | the optional capture step and its dependencies from PR #65 (R1) |
| `payments-paypal` | sale and capture; `unsure` for any refund evidence (R1); webhook verification; the event-to-record mapping of R2; no refund API calls |
| `registry.ts`, `checkout-sweep.ts` | routing by account from PR #65 (R1) |
| storage adapters and conformance | `providerEvent` with a query for unhandled events and a look-up by order; `readMark` (a versioned record, open or closed, created before the read and closed in a commit) with a query for open marks by order and for marks open over 15 minutes; conformance tests for both on every adapter |
| Story Creator payment desk | PayPal event list, lookup by capture id, the chargeback action with the shared ceiling and the overlap choice, mark handled, capture-attempt resolution (R1, R3); the daily check (R4) |
| Story Creator effect handlers | `fulfil` and `reversed` accept PayPal: today both refuse any provider but SUMIT and build the purchase key for SUMIT (`sc:src/lib/billing/payments-core/handlers.ts:61-65`, `sc:src/lib/billing/payments-core/credit-pack-reversal.ts:63-71`, `sc:src/lib/billing/payments-core/credit-pack-fulfil.ts:111,117,253`). The purchase key is built from the payment's own account in both, and SUMIT's existing keys stay byte-identical. The PayPal confirmation before a new grant (R1). |
| `decide.ts` | main's version plus one parameter: the handled payments left out of both completeness checks, for `manualOnly` accounts only (R1) |
| `orders.ts`, `resume.ts`, `worker.ts` | main's versions |

## Regression tests

| Priority | Test |
| --- | --- |
| P0 | Each R2 event type is stored once with its alert; a replay writes nothing; a failed commit returns non-2xx; an unverified event writes nothing. |
| P0 | No R2 event changes a payment fact, a balance or a credit (I2). |
| P0 | A read's evidence commit conflicts: it is retried and stored once. It fails throughout: the read throws and commits no decision; a later R2 webhook for that refund is stored and blocks the grant. A resolved hold with stored evidence: later reads are complete and the watch ends after 7 days. The same PayPal reference booked as a refund and then as a chargeback is refused. |
| P0 | Only `prepareCapture`'s read shows a refund row: the evidence is stored and alerted, and no grant follows. A capture `PENDING` at grant time: the grant waits, nothing is stored as evidence, and it is granted once `COMPLETED`. After *not captured*, the checkout closes as unpaid and is watched at 1, 3 and 7 days. |
| P0 | `confirmCapture` with a `PENDING` refund row, the capture still `COMPLETED`, and no webhook: the grant is refused and the evidence is stored and alerted. A webhook stored between confirmation and the grant transaction: refused inside the transaction. |
| P0 | `requestRefund` and `claimRefund` refuse a PayPal payment and still work for SUMIT. Two concurrent desk bookings below the ceiling: one commits, the other returns to the desk. |
| P0 | A sale read that already shows a refund holds the payment; it is not delivered. A stale read without the refund that wins later does not deliver either, because `confirmCapture` sees the refund at PayPal, with or without its webhook; both finishing orders. The owner dismisses the hold. |
| P0 | A grant that succeeded but whose effect completion was lost, then a refund event: the retry returns `delivered`, not `blocked`, and a desk refund takes the credits back. |
| P0 | Desk: a refund of 30 then a loss of 30 on 100, and a loss then a refund, each require the overlap choice; a booking past the payment is refused, also when two desk actions race. |
| P0 | Two verified events without readable ids and different bodies are stored separately; a replay of each writes nothing. |
| P0 | A capture attempt `unknown` alerts after 15 minutes; *not captured* does not cancel; a paused worker's late capture is read within the extended watch and follows main's rules. |
| P0 | A webhook stored after the decision transaction and before `addPaymentCredits`: no credits. A sale read that shows a `PENDING` refund row stores the evidence and its alert before the decision, also when the decision commit then fails. A read that dies after its mark: the grant stays blocked and the mark alerts after 15 minutes. A capture `succeeded` with no read showing it alerts after 15 minutes and is never captured again. A delivered-then-refunded payment handled on the desk ends its watch. Two workers on one attempt, one granting and one refusing on a new event, in both orders: the effect completes as `delivered` when credits were granted. Two concurrent reads with the same evidence digest: one alert, both marks removed. Two concurrent reads with no evidence during a grant: the grant retries and credits are granted once, no hold. The desk's *fulfilled* on a hold seen only as `PENDING` releases it only after a read records `succeeded`. *Not captured* decided 8 days after expiry: reads continue 7 more days. A mark closed by the owner while its worker is paused: the payment is held, not delivered, and the woken worker's evidence is stored. `confirmCapture` with the capture missing, `DECLINED`, or a different amount: held, not granted. After *not captured*, `cancel` is refused and the checkout closes only as unpaid on schedule. A read with a refund row and no capture id, also one the adapter reports as unreadable, stores evidence by order, including in `confirmCapture`; a later read showing a clean capture without it does not grant. |
| P0 | A dispute loss of 30 and a reversal of 30 on 100 (both chargebacks): the second requires the overlap choice. |
| P0 | A verified event with an unparseable or unknown body is stored and alerted; a commit returning `false` is acknowledged only if the record exists. |
| P0 | A mixed sweep and read with a SUMIT subscription and a PayPal checkout routes each to its own provider. A capture attempt left `sent` alerts after 15 minutes. |
| P0 | Story Creator: a PayPal credit pack is fulfilled and reversed with its own purchase key; SUMIT purchase keys are unchanged. |
| P0 | Capture: lost answer, concurrent capture, cancel during a sent capture. |
| P0 | The desk's refund and chargeback actions on a delivered PayPal credit pack take back the unused credits once; a repeat with the same reference does nothing. |
| P0 | Built from main: all main suites pass unchanged, including subscriptions; no `providerEvent`, capture step or desk change touches SUMIT records. |
| P1 | The daily check alerts on an event unhandled for 3 days. |

## Process

1. The owner approves this document.
2. Build from main: Codex writes, Claude reviews, Codex runs an independent review. Gates: `pnpm test`, the conformance
   suite, and Story Creator's `pnpm precommit:full`.
3. Sandbox run by the owner (`pr:docs/paypal-core.md`, rewritten for this phase): a sale; a refund in the dashboard, then booking it in the desk; a
   dispute won and one lost; a reversal. Each event appears on the desk and alerts.
4. Release, then Story Creator enables PayPal.

## Separate from this document: the customer agreement

Today the terms say only that purchased credits are non-refundable except as required by law. They say nothing about
disputes and chargebacks, the unused balance on refund or account closure, or the statutory cancellation right for
distance sales. Those changes need a lawyer's review and are tracked apart from this document.
