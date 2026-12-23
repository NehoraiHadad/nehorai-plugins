# PayPal subscriptions on the payments core

Status: **approved by the owner 2026-12-22 (D-PS1..D-PS7 as proposed); v3, approvable for a test-first build** (Codex round 3, 2026-12-22). Rounds: 16 → 7 → 7 narrow items, no P0; the round-3 items are binding acceptance tests in §11. Map in §10. Owner request: PayPal subscriptions, planned and built.
Scope: `@nehorai/payments` core, `@nehorai/payments-paypal`, `@nehorai/payments-firestore`, and Story Creator.
Follows the industry standard: PayPal Subscriptions API (`/v1/billing/*`), the buyer approves once on PayPal and
PayPal bills each cycle; the merchant grants per verified payment.

Related: `paypal-core-semantics.md` (phase 1: PayPal credit packs, post-sale money by hand),
`paypal-money-ledger-deferred.md` (automatic refunds, deferred), Story Creator
`docs/billing/payments-core-subscriptions.md` (SUMIT subscriptions) and `payments-architecture.md` §4b (N5, N6/D10, N9–N11).

## 1. Goals and non-goals

Goals
- A user can subscribe to an app plan with PayPal, in ILS, next to SUMIT.
- Credits/entitlement are granted **once per verified PayPal payment** (sale), never on approval or activation alone.
- Cancel (user, admin, erasure, buyer at PayPal) stops future billing and keeps paid time.
- Renewals, failures and cancellations are discovered without relying on webhooks (webhooks only trigger reads).
- SUMIT subscriptions behave exactly as today (invariant **I3** of phase 1 extends to this work).

Non-goals (this round)
- Automatic refunds or disputes. A refund/reversal of a subscription sale is post-sale money: stored, alerted and
  booked by the owner on the desk, as in phase 1 (**I2**: nothing changes money automatically).
- Plan change (upgrade/downgrade) and proration. A user changes plan by cancelling and subscribing again.
- Resume of a cancelled PayPal agreement in place (PayPal cannot reactivate a cancelled agreement; §6.6).
- Card replacement: the buyer manages the funding source in PayPal.

## 2. Verified facts (sandbox, 2026-12-22, staging app)

Raw notes: `C:\projects\pp-sub-probe-findings.md`. Plan `P-98L15938RW505101BNMVNW7A` (DAY×1, 5.00 ILS,
`total_cycles: 0`, `auto_bill_outstanding: false`, `payment_failure_threshold: 1`), subscription `I-GY573NMK6WNE`.

| # | Fact | Source |
|---|---|---|
| V1 | ILS plans are accepted and charged (5.00 gross, 1.37 fee, 3.63 net). | sandbox |
| V2 | With `user_action: SUBSCRIBE_NOW` the first cycle is charged **at buyer approval**; status turns `ACTIVE` a second later. | sandbox |
| V3 | `next_billing_time` is the next cycle's date at **10:00:00Z**, not approval + interval. | sandbox |
| V4 | `PAYMENT.SALE.COMPLETED`: `resource.id` = sale id, `state: completed`, `billing_agreement_id` = `I-…`, `custom` = our `custom_id`, `amount {total, currency}`. | sandbox |
| V5 | `/subscriptions/{id}/transactions` lists the same id as the sale (`status COMPLETED`, gross/fee/net, `time`). | sandbox |
| V6 | The transactions list **lags**: empty ~2–3 min after the charge, present within 6 min. | sandbox |
| V7 | `BILLING.SUBSCRIPTION.CREATED` at create (carries `custom_id`); `ACTIVATED` and `SALE.COMPLETED` ~5 s after the charge. | sandbox |
| V8 | Event types no webhook subscribes to are not recorded at all (`/v1/notifications/webhooks-events`). | sandbox |
| V9 | `PayPal-Request-Id` on create plan / create subscription; keys kept 72 h. | PayPal docs |
| V10 | Buyer can cancel from the PayPal account; `/cancel`, `/suspend`, `/activate` need a `reason`, return 204. | PayPal docs |
| V11 | Plan price changes reach existing subscribers after a 10-day notice; a plan's `pricing_scheme` is versioned. | PayPal docs |

Pending probes (must close before the build is merged, each a line in §9):
P1 renewal (2026-12-23 10:00Z): sale event, list lag, `next_billing_time` advance. P2 buyer cancel → event + status.
P3 refund of a subscription sale (owner, dashboard) → `PAYMENT.SALE.REFUNDED`, transaction status.
P4 failed renewal → retries, `PAYMENT.FAILED`, `SUSPENDED` (negative testing; may be untestable in sandbox).
P5 lifetime of an unapproved `APPROVAL_PENDING` agreement and whether it can be cancelled.
P6 a monthly plan approved on the 29th–31st: what `next_billing_time` PayPal picks (decides §6.3).

## 3. The two subscription models

| | SUMIT (today, unchanged) | PayPal (this design) |
|---|---|---|
| First payment | Hosted page, card saved | Approval page; PayPal charges cycle 1 at approval (V2) |
| Standing order | Created by us after the first payment is judged | **The agreement `I-…`, created by the checkout before any payment** |
| Who bills renewals | SUMIT | PayPal, on its own cycle dates (V3) |
| Period boundaries | Core calendar (`periods.ts`) | **PayPal's cycle dates, learned from reads** (§4.4) |
| Renewal discovery | Account-wide listing (`listPayments`) | Full per-agreement transaction history (V5), webhooks only trigger reads |
| Order status | `listOrders(customerId)` | `GET /subscriptions/{id}` |
| Resume after cancel | New standing order on the saved card | Not offered this round (D-PS2) |

## 4. Core changes (`@nehorai/payments`)

All PayPal behaviour lives behind `kind: 'agreement'`. Every SUMIT code path keeps its current logic and records
(**I3**); the only shared changes are the index (§4.1) and the worker order fix (§4.8), which is also a SUMIT bug fix.

### 4.1 Several subscription providers, one routing adapter per account

- `subscriptions.providers: Array<{ account, kind: 'standing_order' | 'agreement' }>`. The provider object is the
  account's **single registered adapter** in `providers[]` (`registry.ts:22-35` refuses duplicate accounts), so the
  PayPal adapter becomes one object per merchant that serves packs **and** subscriptions, routing by checkout kind
  (`owns()` widens to `credit_pack | subscription_first`). Pack payment keys, references and request ids do not
  change. The old single `subscriptions.provider/account` form normalizes to one `standing_order` entry.
- The sales flag gates **only `subscribe`** (per account: `salesEnabled(account)`). The adapter stays registered while
  any record names the account, so renewals, cancels, webhooks and erasure keep working when sales are off.
- `Subscription.account` (new). Old SUMIT records have none; readers default it to `subscriber.account`.
- **Customer lookup (corrected 2026-12-23: no new field, no backfill).** `subscribersByCustomer(account, customerId)`
  filtered on the subscriber's top-level account, so a subscriber whose later subscription is on another account was
  never found by that account's reads. It now matches the account and the customer **of the same subscription**
  (`hasCustomer`, `accountOf`). Firestore already stores `customerIds` for every subscription on every document, so it
  queries that field alone and matches the account in memory. The planned `customerKeys` field, dual query and backfill
  are not needed. Postgres: migration 0006 replaces the function; no new column.
- One live-or-pending subscription per subject across providers (unchanged rule).
- One `Scan` per `standing_order` account; agreement accounts have no account scan.

### 4.2 Manual accounts may subscribe, through agreements only

`manual()` stays true for every PayPal account: it means **post-sale money is manual**. `runtime.ts:86` allows a
manual account in `subscriptions.providers` only with `kind: 'agreement'`. `requestRefund`/`claimRefund` stay refused;
refunds of subscription sales are booked on the desk (`recordExternalRefund`/`recordChargeback`, keyed by sale id).

### 4.3 The agreement, as built

This replaces the first draft's separate cycle, page and queue machinery (its history is in §10 and §11).

- `Subscription.agreement` (`core/subscriptions.ts`) holds the agreement id, its last status with PayPal's own time,
  and every sale ever read with one decision each.
- **One read, one decision.** `readAgreement` returns the status and the whole sale history. `applyAgreementRead`
  (`core/agreements.ts`, pure) decides everything from it: the first page, the periods, the end and the next look.
  The checkout sweep and the renewal queue never decide an agreement's money. A partial history is a failed read.
- **Identity is separate from capture.** An `I-…` named by any answer or webhook is stored, also on a closed page
  (`observeAgreement`). A second agreement under the same reference is not ours: its event goes to the owner.
- **One purchase per buyer, whichever is found first.** Two closed pages may both turn out to be paid in time. The one
  admitted first wins, from its admission and not only from its delivery. The other is held `late` with a refund task,
  and the owner cannot release a held sale beside it.
- **Lateness uses PayPal's timestamps**, never the time we noticed. A sale charged before the page deadline completes
  the purchase whenever it is seen. One charged after it, or after a stop, is held `late` with a refund task.
- **First charge** (D-PS4): due + 24 h, decided only on a read taken at least 6 h after the due time.
- **Cancel does not decide money.** It ends future billing and counts only when a later read shows it.
- **An unapproved agreement cannot be cancelled** (P5: 404). It is read at least every 7 days, so it is cancelled before a second charge if the
  buyer approves the old link. It does not block a new purchase. An erasure waits until it is closed.
- **A 404 is believed only before approval.** An approved agreement does not vanish, and another account's
  credentials look exactly the same. It is reported as unreadable, and nothing is concluded.

### 4.4 Periods and their order

- Sales are taken in PayPal's time order, and the next one is admitted only after the previous one is settled
  (delivered, refunded or dismissed). Access advances only from delivered sales.
- The newest sale's period ends at `next_billing_time`, when the same read counts exactly the known sales in
  `cycles_completed` and the date is within one interval. Every other period is one plan interval from the start of its
  cycle, which is the end of the period before it. When a sale was charged is no boundary: it may have been a retry.
- A held sale gets its end from the same reads, so the owner's release gives the period PayPal names.
- Amount and currency must equal the frozen terms, and the grant guard (§4.5) must pass.

### 4.5 Grant guard (blocker 1)

`period_paid` today checks only booked reversals. A PayPal refund webhook may be stored but not yet booked by the
owner (manual, phase 1). For agreement periods the grant transaction re-reads, inside the same transaction:

- stored provider events for the account with `captureId = saleId` and kind `refund`/`reversal`/`dispute`
  (`ingestProviderEvent` writes them; see `evidence.ts`), and
- `agreement.sales[saleId]`: every read records each sale's latest status; a sale ever seen `REFUNDED`/
  `PARTIALLY_REFUNDED` keeps `seenRefundedAtMs` (never cleared). It must be `COMPLETED` with no `seenRefundedAtMs`.

The same check runs again in the **delivery** transaction (the `period_paid` handler's grant, through the core's
`canGrant` hook for agreement periods), so evidence recorded between admission and delivery still stops the credits.
The handler first replays an answer it already saved. The core never refuses in its place: a grant whose answer was
lost would then look undelivered, and a later refund would not take the credits back.

Any of them → the cycle decision is `held` for the owner (not granted, not ended); resolution is §4.10. A refund that arrives after the grant follows the existing reversal
rules (credits taken back from the period's lot).

### 4.6 Status and cancel

- Status map: `APPROVAL_PENDING`/`APPROVED` → `pending_first_payment`; `ACTIVE` → `active`; `SUSPENDED` →
  `in_dunning`; `CANCELLED` → `canceled`; `EXPIRED` → `ended`; anything else → `unknown` (never `past_due`).
- `cancelOrder(id)` sends `POST /cancel` with a reason; done only when a read shows `CANCELLED`/`EXPIRED`. A 422 is
  resolved by a read, never treated as done.
- Buyer cancel: a read (triggered by the webhook if P2 confirms it fires) shows `CANCELLED` with no stop of ours →
  `Stop.by = 'customer_at_provider'` (`customer_at_sumit` stays a read alias).
- `SUSPENDED` after failures: not entitled past `paidEndMs + graceDays`; at `endUnpaidAfterDays` the system stop
  `unpaid` cancels (§4.8 for the order of operations). We never `/activate` (I2).

### 4.7 Reversal of a subscription sale (corrected)

`applyReversal` does **not** stop on every refund (`apply-reversal.ts:52-72`): it stops a live subscription only when
the **latest** period is fully reversed before `paidEndMs`; an earlier period or a partial refund marks the period
and leaves the subscription live. PayPal agreement periods follow the same rule (I3, no special case). The desk
booking is the only way a reversal is recorded (manual account).

### 4.8 Worker order: decide discovered payments before ending for non-payment (also fixes SUMIT)

Today `run()` checks subscribers (which may stop `unpaid` and send a cancel) **before** deciding pending payments
(`worker.ts:175-182`, `orders.ts:137`). After an outage longer than `endUnpaidAfterDays`, a renewal already found by
the scan is admitted after the cancel was sent: the user paid and the order is cancelled. Fix in both kinds:
- the unpaid stop is decided only when the subscriber has **no undecided pending payment and no undecided agreement
  sale**; otherwise it waits for that decision;
- the stop records the `paidEndMs` it was based on, and the cancel attempt re-checks, right before sending, that the
  subscription's `paidEndMs` is unchanged; a renewal admitted meanwhile withdraws the stop.
- **Residual, by design:** a renewal charged in the instant between that check and the cancel POST cannot be
  fenced (no provider supports a conditional cancel). Money stays correct: the sale was charged before the stop, so
  `tooLate` admits it and the user gets the period it paid for; the subscription then ends at that period's end and
  the user is notified. It needs a charge more than `endUnpaidAfterDays` (14) after the paid end, past PayPal's retry
  window (≈10 days, §4.9), so it is a near-impossible race, documented rather than hidden.
This is a defect in production SUMIT behaviour; it ships first, on its own, with a failing-before test (§8).

### 4.9 Discovery schedule

Per agreement subscription, reads at: approval + 10 min, + 1 h, + 6 h; each cycle end − 1 h, + 6 h, + 1 d, + 3 d,
+ 6 d, + 11 d (PayPal retries every 5 days, two retries); then daily until `endUnpaidAfterDays`; plus an immediate
read on any webhook for the agreement. A single empty read proves nothing (V6); "not paid" is concluded only by time.

### 4.10 Cycle decisions and the owner's resolution

Every sale ends in exactly one decision in `agreement.sales[].decision`: `granted`, `held`, `refunded` or
`dismissed`. Later cycles progress past any **terminal** decision (`granted`, `refunded`, `dismissed`), never past
`held`.

New core operation `resolveAgreementCycle(subjectId, sequence, index, decision, proof)` for the owner's desk:
- `grant`: requires a read taken now showing the sale `COMPLETED` under the agreement with matching terms, plus the
  owner's audited note on each blocking event (e.g. a dispute won). Admits and delivers exactly once
  (`period_paid:<paymentKey>`).
- `refunded`: the sale was refunded at PayPal (booked with the existing desk proof); no grant; the cycle is terminal.
- `dismissed`: the owner decides not to grant (e.g. a `late` sale to be refunded by hand); terminal, no grant.
Entitlement follows granted cycles only; a `refunded`/`dismissed` cycle gives no paid time.

### 4.11 Ordered delivery

No ordering exists between effects: §4.4 creates a sale's `period_paid` effect only after the previous sale is settled.

## 5. PayPal adapter (`@nehorai/payments-paypal`)

- One adapter per merchant (§4.1): packs unchanged; `subscription_first` creates the agreement.
- **Catalog**: one product per app; one plan per `(environment, merchant, app, planId, amount, currency)`,
  created on demand with `PayPal-Request-Id = sha256` of that full identity, stored by the app under the same key.
  Before an approval link is returned the adapter reads the plan and checks its id, product, price, currency, interval,
  `total_cycles 0`, `auto_bill_outstanding false`, `payment_failure_threshold 1`, no setup fee and no tax added to the
  price; a mismatch refuses the checkout. A price change makes a new plan;
  existing agreements keep their terms (no `update-pricing-schemes`, so V11 never applies to us).
  Plan settings: `MONTH×1`, `total_cycles 0`, `auto_bill_outstanding false` (D10), `payment_failure_threshold 1`,
  no setup fee.
- **Create**: `POST /v1/billing/subscriptions`, `custom_id` = checkout reference (N9), request id = sha256(account,
  'create', reference), `SUBSCRIBE_NOW`, `NO_SHIPPING`, locale, return/cancel URLs. **Never sent twice:** in the
  sandbox (2026-12-23) a repeated request id returned the same product and plan, but a second agreement. After a lost
  answer the page closes unpaid. Nobody received that agreement's approval link, so it cannot be charged. When its
  `CREATED` event arrives the agreement is followed like any other unapproved one, and an erasure waits for it too.
- **Reads**: `readAgreement(id)` = `GET /subscriptions/{id}?fields=plan` (the plan gives the interval), then the full
  history `/transactions?start_time=<agreement create − 1 d>&end_time=<now>`, over every page. The unique sales must
  equal every `total_items` PayPal declares, and a next-page link must name the same agreement and range; anything else
  is a failed read. PayPal's schema requires neither field, so an answer with no list and no count is an empty history.
- **Errors**: stored and logged messages hold the operation, the HTTP status and PayPal's codes, never its free text.
- **Webhook**: verify as today; `BILLING.SUBSCRIPTION.*` (`CREATED` too) and `PAYMENT.SALE.COMPLETED/PENDING/DENIED` → locate the
  subscription by our reference and agreement id (stored first if not known yet) and read at once; `PAYMENT.SALE.REFUNDED/REVERSED` and
  disputes on a sale → `ingestProviderEvent` with `captureId = saleId` (desk + grant guard); an unknown agreement →
  stored `other` and alerted. The webhook subscription must include these event types (V8).

## 6. Story Creator

- **6.1** One PayPal adapter (packs + subscriptions); `subscriptions.providers = [sumit, paypal?]`;
  `PAYPAL_SUBSCRIPTIONS_ENABLED` gates only the subscribe button and `subscribe` for PayPal.
- **6.2** Plans store `paypal_plans/{env}:{merchant}:{app}:{planId}:{priceVersion}:{currency}`.
- **6.3** Billing page: "Pay with PayPal" next to the card button on each plan; shared return route; the core decides.
- **6.4** Subscription screen: provider shown; "replace card" SUMIT only; PayPal: link to manage autopay in PayPal;
  cancel for both; a cancelled PayPal subscription can be bought again after its paid time ends (D-PS2).
- **6.5** Desk: subscription sales found by sale id; refunds booked as today.
- **6.6** Notices: "cancelled in PayPal" wording for `customer_at_provider`.
- **6.7** Erasure: cancels agreements, including unapproved ones once they can bill; `provider_quiet` waits for all.
- **6.8** The PayPal webhook in the developer dashboard adds the §5 event types (owner, with the release).

## 7. Invariants

- **I1** A verified PayPal event is never acknowledged unless committed. **I2** We never refund, capture outstanding
  or `/activate`; `cancelOrder` is the only provider mutation after checkout. **I3** SUMIT unchanged except §4.1 index
  and the §4.8 fix. **S1** One grant per sale id. **S2** No grant without a `COMPLETED` sale listed under the bound
  agreement, matching terms, passing §4.5. **S3** One live-or-pending subscription per subject across providers
  (an old unapproved link excluded, and a sale on its way to the app included), also when both were paid. **S4** A cancel is done only when a read confirms it. **S5** Cycle boundaries come only
  from PayPal reads and never move once learned. **S6** Agreement sales are decided per agreement in time order.

## 8. Test plan (test-first)

Ship order: (1) §4.8 worker fix with a failing-before SUMIT test; (2) core + fake PayPal scenario suite; (3) adapter;
(4) app (the planned Firestore index and backfill turned out unnecessary, §4.1).

Fake-PayPal scenarios (each must fail on a naive implementation): first sale at approval with list lag; webhook before
the list; duplicate/reordered webhooks; retry on day 11 then on-time next cycle (Codex #2); two renewals discovered
together, processed in reverse document order (#4); renewal visible to a checkout re-read (#5); outage > 14 days with
a found renewal (#6, SUMIT too); late create answer on a closed checkout (#7); cancel one minute after paying with an
empty list (#8); old approval link approved after abandonment (#9); approval at the page deadline and N11 timing (#10);
SUMIT subscriber subscribing with PayPal later (#12); one adapter for packs and subscriptions (#13); sales flag off
with live agreements (#14); refund of an earlier vs latest period (#15); same plan in two currencies (#16); refund
webhook stored but not booked before the grant (#1); buyer cancel; suspend → unpaid → cancel; erasure with a pending
agreement. Round 2: refund seen by a later read before delivery (#1); outage spanning a cycle end (#3); abandoned
link approved and cancelled between reads (#9); two cycles admitted together with reversed effect ids and two
concurrent effect workers (N1); dispute held then won and resolved by the owner (N2); approval just before the page
deadline observed after it (N3). SUMIT regression suite unchanged.

Sandbox end-to-end on staging (owner approves as buyer): daily test plan → renewal → buyer cancel → desk refund.

## 9. Open items and owner decisions

| Id | Question | Proposal |
|---|---|---|
| P1–P6 | Pending probes (§2) | Close before merge; P4 (failures) may stay a fake-PayPal test only |
| D-PS1 | Providers on a plan card | Both; card first; PayPal behind `PAYPAL_SUBSCRIPTIONS_ENABLED` |
| D-PS2 | Resume for PayPal | Not this round: after cancel, buy again once the paid time ends (Codex #11: resume needs its own state machine) |
| D-PS3 | Plan change | Out of scope (cancel, then subscribe) |
| D-PS4 | N11 deadline | First charge due + 24 h, decided only on a read ≥ 6 h after the due time |
| D-PS5 | Refund/reversal of a subscription sale | Manual desk; existing reversal rule (§4.7) |
| D-PS6 | Grace and unpaid end | Same as SUMIT (`graceDays`, 14 days) |
| D-PS7 | §4.8 SUMIT fix | Ship first, separately, as a production defect fix |

## 10. Codex round 1 → v2

| # | Finding | Where addressed |
|---|---|---|
| 1 (P0) | Grant after an unbooked refund | §4.5 grant guard |
| 2 | Retry shifts the expected next charge | §4.4 boundaries from reads, not charge times |
| 3 | `next_billing_time` attached to the wrong sale | §4.4 learned, append-only cycles |
| 4 | Processing order by document id | §4.4 per-agreement ordered decision |
| 5 | Renewal seen by checkout re-read becomes duplicate | §4.3 sale ownership |
| 6 | Unpaid cancel before deciding a found renewal (SUMIT too) | §4.8 |
| 7 | Agreement id dropped without capture / late answer | §4.3 identity separate from capture |
| 8 | Cancelled + empty list treated as unpaid | §4.3 cancel does not decide money |
| 9 | Abandoned APPROVAL_PENDING agreement | §4.3 `abandoned_pending` |
| 10 | Deadlines conflated | §4.3 separate deadlines |
| 11 | Resume has no state | D-PS2: no resume this round |
| 12 | Customer index by top-level account | §4.1 `customerKeys` + transition |
| 13 | Two adapters for one account | §4.1 one routing adapter |
| 14 | Sales flag removes the adapter | §4.1 flag gates `subscribe` only |
| 15 | Reversal stop rule misstated | §4.7 |
| 16 | Plan request id without currency | §5 full identity key |

### Round 2 → v3

| # | Finding | Where addressed |
|---|---|---|
| 1 | Refund seen by a later read not fenced before delivery | §4.5 `agreement.sales` + delivery-time check |
| 3 | Fallback to today's `next_billing_time` for an old cycle | §4.4 attach only when `cycles_completed = k+1`; interval rule otherwise |
| 6 | Check-then-cancel race | §4.8 residual, documented with its money outcome |
| 9 | Abandoned link approved then cancelled between reads | §4.3 full-history reads until closed |
| N1 | Ordered admission, unordered delivery | §4.11 `after` chain |
| N2 | No way to release a held cycle | §4.10 `resolveAgreementCycle` |
| N3 | Observation time used as approval time | §4.3 cycle-0 sale timestamp as anchor |

## 11. Round 3: binding rules and acceptance tests

Codex round 3: approvable for a test-first build; each item below is a rule of the build and a failing-first test.

| # | Rule | Acceptance test |
|---|---|---|
| R3-6 | The check-then-cancel residual: a charge made **after** the stop is held `late` (`tooLate`, `renewal.ts:28`) with a refund task for the owner and an alert; the user keeps paid time up to the stop's period end. (Corrects §4.8's "admitted".) | Renewal committed between the fence check and the cancel POST → held late, owner task, no grant |
| R3-N1 | §4.11's predecessor condition is the predecessor **cycle decision** being terminal (`granted`/`refunded`/`dismissed`), not its effect being done. A `blocked` delivery sets the cycle to `held`, which stops successors. | Cycle k blocked at delivery, k+1 admitted → k+1 waits |
| R3-N2 | `resolveAgreementCycle(grant)` re-arms delivery under a new effect id `period_paid:<paymentKey>:r<n>` (the original id may be completed `blocked`); the app grant stays idempotent by `(paymentKey)` so a retried refusal cannot double-grant. | Held → owner grant → exactly one credit grant, also after a crashed and retried resolution |
| R3-N3 | One rule for a cycle-0 sale found late: charged before the page deadline **and** no other subscription of the subject is live or was admitted since → completes the purchase; otherwise → agreement cancelled, sale held `late`, refund task. Decided in the subscriber transaction that would admit it (atomic with any competing activation). | Sale before deadline seen late, with and without a newer purchase B, both discovery orders, concurrent activation |
| R3-B1 | For agreement subscriptions, entitlement (`paidEndMs`, `entitledUntilMs`, the `entitlement` effect) advances only from cycles whose credits were **delivered**; the entitlement effect re-checks the cycle decision and is superseded when a cycle turns `held`. | Refund evidence between admission and delivery, both effect orders → no access extension |
| R3-B2 | `abandoned_pending` closes when: the provider status is terminal, a full-history read ≥ 6 h after it exists, and **every recorded sale** has a terminal decision. "No sale" applies only to agreements that never charged. | Abandoned link approved, charged, cancelled, refunded and resolved → closes; `provider_quiet` fires |

