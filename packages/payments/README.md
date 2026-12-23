# Shared payments core

## Checkout checks and provider activity (0.9)

Run `runDue` every five minutes, including when sales are off. An unpaid
checkout is due 5, 15 and 30 minutes, 2 and 6 hours, then 1, 3 and 7 days
after opening. Include each slot up to and including actual provider expiry.
A five-minute cron picks up the first three slots at ages [5, 10), [15, 20)
and [30, 35) minutes. There is no early allowance.

While still open, check again 15 and 60 minutes after expiry. Only a complete
listing started at or after the closing threshold can establish nonpayment.
Paid and closed pages are checked 1, 3 and 7 days after expiry. A refused
page has no watch. Call `settle` or `settleReference` immediately on return
or webhook. A read covers only slots due when it began. Later slots stay
fixed. Failed, incomplete or undecided reads retry in five minutes while
open or within a day during late watch, even beyond the last slot.

A `Settlement` has a `state` for the return page: `open`, `unreachable`,
`confirming`, `held`, `paid` or `unpaid`. It is decided here for every provider
and kind of order, so an app only words it. `confirming` includes a capture that
was sent and is not yet proven by a read. Never offer to pay again over it.

Every call except `runDue` runs the effects it just committed before it returns:
a refund booking calls `refunds.reversed`, a stored webhook sends its alert, a
fulfilled hold delivers. A handler that throws does not fail the call. Its effect
stays due and `runDue` retries it, so keep running `runDue`.

**Custom providers must change `observe`** to return a function.

```ts
observe(checkouts: readonly Checkout[]): Promise<(checkout: Checkout) => Promise<CheckoutObservation>>
```

Read one listing per account, then fetch details only when called for a
checkout. The sweep checks the deadline before each claim, skips lost claims
and commits each decision before claiming the next. A return or webhook calls
`const judge = await provider.observe([checkout])` then `await judge(checkout)`.
Use the checkout's reference and own time window. Stamp `readAtMs` when its
listing begins, even if the detail reads happen much later.

Neither step should throw. Return `unreadable` for a failed listing. Set
`complete: false` when the evidence is incomplete or contradictory. Also set
`truncated: true` for a missing page so an open checkout waits for a full
listing before manual review. Conflicting customers can require immediate
review. An unresolved payment goes to review when the watch ends. Only a
complete read can prove nonpayment.

When upgrading, replace `sweepEveryMs` with `afterOpenMs` and both
`lateWatchEveryMs` and `lateWatchForMs` with `lateWatchMs` in custom
`CheckoutPolicy` values. Supply ascending millisecond offsets. The final
late offset ends the watch. If calling `recordPage` directly with a custom
policy, pass it as the fifth argument for changes to the provider expiry.

Handle `provider_rejected` in `handlers.alert`. A definitive refusal
(`rejected` or `unauthorized`) to open a page or keep the key active
queues at most one alert per provider and merchant account per Israel
calendar day. The page answer and closure commit first. An alert write
failure leaves the buyer's result intact. The first message is in `detail`,
the identity in `account`. A timeout does not trigger it. Continue deduplicating delivery by effect key.

Providers with expiring credentials supply `account` and an authenticated
`keepAlive()` returning `ReadResult<void>`. Use that same account on checkout
and subscription calls. In `createPayments` set `keepAliveAfterMs` to a
positive interval or `false` to disable it.
The default is 100 days. With no previous success recorded the first idle
run checks immediately, since an existing key may already be old.
Only `runDue` touches activity storage, after the effects queue. A successful
checkout or subscription read for that account refreshes its clock at most
once a day. Otherwise the worker checks for inactivity. A failed probe
retries after a day. A refusal alert queued by a probe is delivered on a
later sweep. Monitor `runDue().errors` for outages.

Two apps sharing the same key in separate databases each keep their own
activity clock and daily alert. Each may probe the key and alert independently.

Custom stores must support `get` and versioned `commit` for the new
`providerActivity` record. Upgrade all payments adapters together.
No new Postgres migration or Firestore index is required.

## Upgrading to 0.8.0

- **Check `.ok`.** `if (!(await resolveHold(...)))` silently stops catching refusals because
  both outcomes are objects. Check `result.ok` on `payments.resolveHold`, `payments.resolveOwed`,
  `admitHeld` and all refund operations. Only successful `admitHeld` results have `writes`.
- Replace the `refunded` hold action and refund notes on `resolveOwed` with
  `payments.refunds.recordExternalRefund(paymentKey, proof)`. Supply `refunds.reversed`
  for payments that may have been delivered. Held deliveries now require the exact amount
  and currency. Remove the `amount` override.
- Existing void `fulfil` handlers compile. Deduplicate delivery by `paymentKey`, save
  refusals by attempt and serialize grants with reversals. `close` can follow a hold
  decision and must leave delivered orders alone. See the handler rules below.
- Postgres requires 0001 then 0003, with 0002 between them only for subscriptions.
  Update set-returning RPC lists as shown in the Postgres README. In Firestore rewrite
  subscribers with open obligations through the adapter to populate `openOwedAtMs`.
  Custom stores need `dueReversals` and `reversalsForPayment`. Subscription stores also
  need `subscribersWithOpenOwed`.
- Use `initialBalance(succeeded)` when constructing new `PaymentFact` records.
  Old facts are normalized on read by the core. Update exhaustive switches for
  `reversal` and `reversalClaim` records, `reversed` tasks and subscription endings,
  `blocked` holds, `charged_back` resolutions and the new alert reasons
  (`owed`, `delivery_conflict`, `recovery_incomplete`, `reversal_due`, `reversal_conflict`).

## Operator actions

On the server, use `payments.openHolds(limit)` and, with subscriptions configured,
`payments.openOwed(limit)`. Both return `{ rows, more }`, oldest first. Increase `limit`
when `more` is true to see newer entries. A hold with `proven: false` has no
confirmation of payment. Verify it before authorizing delivery, even when `fulfilled`
is offered. An obligation with a missing payment has null payment details and no actions.

Rows include the payment key and id, paid amount and currency, remaining refundable
balance, subject, frozen order, reason and available actions. A renewal uses its
subscription's original order. Authorize the operator in the app and expose only
the fields needed by the UI. Keep app checks such as stock, quotes and erasure.

Actions are a snapshot. The core checks again on write. For a held renewal use the
offered `renewal.period` and one of `renewal.overrides`. The amount and currency
must always match. Use the named refund methods below for refund actions.
Only `late_grant` and `superseded` obligations accept `resolveOwed`.

```ts
const result = await payments.resolveHold({ paymentKey, action: 'fulfilled', by, note })
if (!result.ok) return result.reason // wrong_amount, wrong_currency or unavailable
```

Alerts include `subjectId`, `orderId` and `orderKind` when known. Older alerts
and account-wide problems may lack them. Every newly opened obligation has one
alert with `owedKind` and `paymentKey`. A late grant or held renewal uses its
existing alert for this. Deduplicate by the effect key. Consult the live queue
before acting because a proof may have settled the obligation in the meantime.

## When delivery is blocked

For ordinary checkouts, return nothing from `fulfil` after delivery. Throw for a
transient failure. For a final refusal return, for example,
`{ status: 'blocked', reason: 'stock lock expired' }`. Use a short reason safe
for operators. The payment stays paid. Settlement reports `fulfilled: false`.
The core opens a hold with reason `blocked` and the app's reason in `detail`.

In one transaction per `paymentKey`, read the saved answer for this `attempt`
before inspecting stock or order state. Replay it even if the business state changed.
Refuse an older attempt, a recovered payment or a second delivery. Persist the
attempt and its answer with the refusal or the delivery. A worker whose lease
expired can still resume. Lease retries share the same attempt and effect key.
Investigate a `delivery_conflict` alert immediately. The app reported delivery
after a saved refusal, possibly after a refund.

An operator can authorize another attempt with `resolveHold` and action
`fulfilled`. It has a higher attempt and a fresh effect key. Another refusal opens the hold again.
For a return already made use `refunds.recordExternalRefund`.

Implement `close` to release a waiting order once per key. A checkout closed
on holds waits for the last eligible hold to be dismissed or fully reversed.
For a blocked winner only that payment decides closure. Both use reason `held`.
If delivery succeeded but completion was lost before a refund, both `close` and
`reversed` may arrive in either order. Never move a delivered order in `close`. A handler can run again
after a crash, so commit the key and the release together.

## Manual refunds and chargebacks

Run `runDue` regularly, including when sales are disabled.

Switch the admin “refunded” action for holds and owed refunds to
`payments.refunds.recordExternalRefund(paymentKey, proof)`. This is always available.
Check `result.ok` on every refund operation. Success carries `result.reversal`.
Both outcomes are objects, so a truthiness check is unsafe. If delivery is possible, the app must supply
`refunds: { reversed }` to `createPayments`. Otherwise a new request or external
record returns `{ ok: false, reason: 'reversed_handler_required' }` without reserving money.
Open holds and blocked grants need no recovery handler.

Only trusted server code should call these methods. Authenticate the operator and supply
their identity as `by`. Use opaque evidence references. Keep supporting files in restricted
storage. Amounts are positive integers in the original currency's minor unit.

1. Call `requestRefund({ paymentKey, requestId, by, reason, amountMinor, currency })`.
   Keep the same request ID for retries. Each partial refund needs its own ID.
2. Only a **fresh successful** `claimRefund(id, by)` authorizes one dashboard action.
   A request replay, a stored claim or a timeout never authorizes a send. Cancel an
   unclaimed instruction with `withdrawRefund(id, by)`.
3. If uncertain, call `markUnknown(id)` and investigate. A claim left unanswered for an
   hour becomes unknown on the next sweep. The balance stays reserved.
4. Call `recordProof(id, 'proven' | 'failed', proof)`. Supply `by`, the external transaction
   or investigation `reference`, `evidence`, `effectiveAtMs`, `amountMinor` and `currency`.
   A smaller proven refund releases the unused reservation.
   Before recording failure establish that no money moved and the operator cannot still act.
   A failed request requires fresh authorization under a new ID.
5. For a separate return already made, use `recordExternalRefund(paymentKey, proof)`.
   Reconcile outstanding instructions first. Record disputes with
   `recordChargeback(paymentKey, 'open' | 'won' | 'lost', proof)`, keeping the same case
   reference. Disputes and refunds each have their own cap at the original principal.
   A smaller final principal releases the difference. A dispute blocks new voluntary refunds until resolved.
6. For each proven refund or loss call `recordCreditNote(id, decision)` with
   `{ by, decision: 'issued', documentId }` or `{ by, decision: 'not_required', reason }`.
   Open items produce daily reminders. No documents or refunds are issued by these methods.

Other refusals return `{ ok: false, reason: 'refused' }`. A database exception may follow a successful commit.
Read `storage.reversalsForPayment(paymentKey)` before acting. Use `refundableBalance(fact)`
for the amount available for a new request. Full proof closes a matching open hold and
refund obligation. Partial proof leaves the remainder outstanding.

### Delivery order

In the app's own store, serialize `reversed`, `fulfil` and `periodPaid` by payment key.
Use the supplied `paymentKey`. Commit the effect key
and the business change together. A handler can be called concurrently or again after a crash.

* Record each reversal once and apply the highest `reversalVersion`'s cumulative target.
  Cap recovery at the original delivery. A reversal may arrive before the grant. Persist
  that decision so a paused grant cannot restore returned goods. Keep the erasure barrier.
* Recover unused credits from the original lot, cancel unstarted production or revoke
  only the unlock sourced from this payment. Report spent or irreversible delivery as
  `incomplete` for an alert. Never debit an unrelated purchase.
* A partial subscription return leaves access and the period grant intact. A full one
  recovers that period's remaining grant. The core stops billing and shortens access for
  the latest period if proof took effect before its end, even when recorded later. Apply entitlement updates only in increasing subscription and version
  order. Leave later periods and newer subscriptions alone.

### Resuming automatic renewal

After a user cancellation, show the action when `canResume(subscriber, sub, nowMs)`
is true. Call `payments.requestResume(subjectId, sequence)` for that authenticated
subscriber. Requests close one hour before paid time ends, even with sales disabled.
A true result records intent. Show renewal as pending while `sub.resume` is set.
Paid access continues without grace until the replacement exists. Another cancellation,
erasure, reversal of the last period or operator resolution withdraws the request.

Keep running the worker. It verifies cancellation, waits for outstanding creates and
reads the active method before scheduling the original renewal date. There is no
immediate charge. Handle `order_failed` if the deadline passes or no method is active.
Custom subscription providers must implement `activePaymentMethod(customerId)` and
distinguish a successful null from an unavailable read.

Replaced orders stay in `pastOrders`. Review charges on those items as holds.
Investigate `order_unexpected` promptly if a retired item may bill again. Its id
blocks billing clearance until a terminal read. Existing documents need no migration.

### Standing order review

An admitted renewal updates `subscription.paymentMethodId` when the provider reports a
method. A card change raises no alert. `order.terms.paymentMethodId` records the method
used at creation and stays unchanged.

An unanswered create with no observed order can become quiet after `quietAfterMs`.
Matching items enter tracking even while creation is in progress. A successful
create response takes precedence over an inferred id. Conflicts go to review,
and a late answer reopens tracking unless its id was confirmed ended or covered
by an operator decision.
Duplicate references trigger alerts. A previously bound item keeps its renewal
history and can still be cancelled when its id and reference match. A changed
description withdraws that binding. A charge from an unproven item under review
goes to an operator when it can be traced to a single subscription.
The core tracks possibly billable ids separately in `order.observedIds`.
A missing item, a failed or incomplete list, and an unknown
status leave the id open. A terminal read clears that id even if its description
changed. Any open id blocks `provider_quiet` and another subscription.

After verifying every outstanding id at the provider, an authorized operator can
call `payments.resolveOrder(subjectId, sequence, ids, { by, note })` on the server.
Pass the exact outstanding set. For a bound order still missing after an
`order_missing` alert, pass its id alone. Resolution preserves the binding and
renewal history. A stale set or blank operator or note returns
`false`. Success stores the ids, operator, note and time in `order.resolution`
and ends local tracking without sending a cancellation. Existing paid time remains.
For older unresolved orders, the next check recovers ids from subscriber-wide
`order_unresolved` alerts and recorded attempts. Review these conservatively
because legacy alerts lack a subscription sequence.

Renewal scans write pending rows in batches of at most 500 writes including
metadata. The last transaction stores the scan and any incomplete-list alert.
A conflict leaves the scan due for replay. Until a decision is final, scans
retain all recurring item ids seen for a payment so a replay cannot hide a
conflict. Only complete listings advance cursors.
