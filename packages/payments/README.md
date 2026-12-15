# Shared payments core

## Operator actions

On the server, use `payments.openHolds(limit)` and, with subscriptions configured,
`payments.openOwed(limit)`. Each returns at most `limit` entries, oldest first.
Rows include the payment key and id, paid amount and currency, remaining refundable
balance, subject, frozen order, reason and available actions. A renewal uses its
subscription's original order. Authorize the operator in the app and expose only
the fields needed by the UI. Keep app checks such as stock, quotes and erasure.

Actions are a snapshot. The core checks again on write. For a held renewal use the
offered `renewal.period` and one of `renewal.overrides`. The amount and currency
must always match. Use the named refund methods below for refund actions.
Only `late_grant` and `superseded` obligations accept `resolveOwed`.

**Upgrade** — check `result.ok` on every call to `resolveHold`. Both success and
refusal are objects. The pure `admitHeld` also returns `ok` and only success has
`writes`. Remove the old `amount` override.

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

Every Postgres app must apply `0003_payments_reversals.sql` after the subscription
migration before upgrading. Run `runDue` regularly, including when sales are disabled.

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
