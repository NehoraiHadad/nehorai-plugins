# @nehorai/payments-sumit

## 0.18.0

### Minor Changes

- c8ce056: Rules and record ids that apps still wrote themselves now come from the packages.
  
  - `renewalStanding(subscriber, sub, nowMs, money)` says whether a renewal is `not_due`, `undecided` or `past_due`.
    `readRenewalMoney(storage)` reads the money it needs, `renewalOverdue(sub, nowMs)` says when to read it, and
    `RENEWAL_SETTLING_MS` is how long a paid renewal may take to be admitted.
  - `isProviderQuiet(reader, subjectId)`, `checkoutsOf(storage, orderId)`, `checkoutId`, `scanId` and `parsePaymentKey`.
  - `readPayment` takes any reader with `get`, a transaction's `GrantReader` included.
  - The core no longer adds SUMIT's `saveCard` to a subscription's page. `payments-sumit` saves the card itself for a
    `subscription_first` order. An app's own adapter that read `page.saveCard` must look at `checkout.order.kind`.
  - `payments-sumit` exports `SUMIT_REQUEST_TIMEOUT_MS`, its default request timeout.
  
  The adapters accept the new core version.

### Patch Changes

- Updated dependencies [c8ce056]
  - @nehorai/payments@0.16.0

## 0.17.5

### Patch Changes

- ffc6680: A standing order that the customer canceled at SUMIT is reported with `canceledBy: 'customer'`.
- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
- Updated dependencies [ffc6680]
  - @nehorai/payments@0.15.0

## 0.17.4

### Patch Changes

- Updated dependencies [2b05d76]
  - @nehorai/payments@0.14.0

## 0.17.3

### Patch Changes

- Updated dependencies [a8cdb01]
  - @nehorai/payments@0.13.0

## 0.17.2

### Patch Changes

- Updated dependencies [f3aebee]
  - @nehorai/payments@0.12.0

## 0.17.1

### Patch Changes

- Updated dependencies [c1562b6]
  - @nehorai/payments@0.11.0

## 0.17.0

### Minor Changes

- 035300b: Allow subscribers to undo a user cancellation before paid access expires. SubscriptionProvider now requires activePaymentMethod. SUMIT reads the current method before scheduling the replacement on the original renewal date. Update the Firestore peer range for payments 0.10. Existing subscriber documents need no migration.

### Patch Changes

- Updated dependencies [035300b]
  - @nehorai/payments@0.10.0

## 0.16.0

### Minor Changes

- 8feb7ac: Add `SumitBilling.getCustomerPageUrl(customerId)`: SUMIT's hosted page where a customer replaces their card. The new card applies to every standing order of that customer. The link is a bearer link: show it only to that customer and never log it.

## 0.15.0

### Minor Changes

- 8dd8a0a: Use `const judge = await provider.observe(checkouts)` then `await judge(checkout)` to confirm individual payments. `SumitBilling.listCheckouts(window)` shares a listing and exposes `find(reference, startMs?)`. An incomplete shared listing gets a separate read for each shorter window. A failed first page does not. A company mismatch yields `unreadable` without reading. Monitor `listing_incomplete` alerts.
  
  Enable authenticated key maintenance with a single narrow payments listing. Upgrade to payments 0.9, use the SUMIT company ID as the merchant account, keep `runDue` scheduled during idle periods and route `provider_rejected` alerts to operators.

### Patch Changes

- Updated dependencies [8dd8a0a]
  - @nehorai/payments@0.9.0

## 0.14.0

### Minor Changes

- ccd0f87: A payment made elsewhere in the SUMIT company no longer keeps a checkout open. A payment without our reference counts as possibly ours only when it may have moved money, belongs to no standing order, shows no other identifier (Hebrew text is another identifier), and is of exactly the checkout's total or of an amount that cannot be read. Rows that cannot be read whole (not by card, in instalments) are judged by the same parts. Before, one manual charge in the company kept every unpaid order in its window open.
  
  Breaking for code that reads `CheckoutPayments` itself: `unreadable` and `unreadableIds` are replaced by `unread`, each unread row and whether it may be ours. `checkoutOutcome` returns `unknown` for a listing without it, and when the expected total is not one a page can ask for.

### Patch Changes

- 6dd859b: A checkout for an amount or currency that a SUMIT page cannot ask for, left opening by a crash, closes as unpaid again. Its total is checked in form only; whether SUMIT can sell it is checked where the page is opened.

## 0.13.1

### Patch Changes

- 588279b: Serialize delivery by paymentKey and store refusals per attempt. Allow fulfil to report blocked delivery, hold the payment and notify the app through close after final resolution.
- d578ea2: Require the frozen price for held deliveries and remove the amount override. Check the new result.ok on resolveHold, resolveOwed and admitHeld. Identify alerts, notify operators of new obligations and expose openHolds and openOwed on the runtime. Both return { rows, more }. Holds show whether payment was proven and obligations with missing payments have no actions. Subscription stores must implement subscribersWithOpenOwed. Use the updated Postgres migration 0003 and index existing Firestore subscribers with open obligations.
- 64b24fe: Track manual refunds, disputes and credit notes. Check result.ok on every refund operation. Replace refund notes on holds and owed entries with proof. Apply the third Postgres migration before upgrading any app. Update adapter peer ranges for the new core.
- Updated dependencies [588279b]
- Updated dependencies [d578ea2]
- Updated dependencies [64b24fe]
  - @nehorai/payments@0.8.0

## 0.13.0

### Minor Changes

- 91188da: Add createSumitSubscriptionProvider for monthly standing orders, cancellation and renewal reconciliation.

### Patch Changes

- Updated dependencies [6c25e47]
  - @nehorai/payments@0.7.0

## 0.12.0

### Minor Changes

- 9d4b219: List account payments by time window and all standing orders for a customer with their terms. Clean standing order declines no longer prevent unrelated checkouts from closing unpaid.
  
  Use `renewalOutcome` to check a listed renewal against payments/get and retain its standing order IDs for the caller to match.

### Patch Changes

- b322977: Update the payments peer range for the new core contracts.
- Updated dependencies [b322977]
  - @nehorai/payments@0.6.0

## 0.11.0

### Minor Changes

- 102e39c: Add `createSumitCheckoutProvider` (`SumitPage`, `SumitCheckoutProviderOptions`) implementing `@nehorai/payments/core`'s `CheckoutProvider<SumitPage>` over `SumitBilling`. Existing exports are unchanged.

### Patch Changes

- 0c9a706: New entry point `@nehorai/payments/core`: the contract of the shared payments core, for one-time payments. It holds the records (`Checkout`, `ProviderAttempt`, `PaymentFact` with its `Disposition` and `Hold`, `Effect`), the storage interface (`PaymentsStorage`, whose one write is an all-or-nothing `commit` checked by record version), the pure functions that open, settle and cancel a checkout (`openCheckout`, `recordPage`, `decideCheckout`, `cancelCheckout`) and run its effects, and `InMemoryPaymentsStorage` for tests. What a paid order gives is the app's own `fulfil` handler. Nothing runs on it yet: the settle runtime, the database storages and the Next.js adapter follow. Existing exports are unchanged; the adapters are released with it so their peer range accepts this core.
- Updated dependencies [d57589c]
- Updated dependencies [0c9a706]
  - @nehorai/payments@0.5.0

## 0.10.1

### Patch Changes

- 664424d: `SumitDocumentProvider` reads a document date whose offset has no colon (`+0300`) as the instant it names, as 0.10.0 did.
- 60fe4b3: `checkoutOutcome` can now reach `paid`. SUMIT's `payments/list` leaves out the authorization number and document of an approved payment (recorded on the test organization, 2026-12-15), so 0.10.0 judged every approved hosted-page payment `unknown`. `findPaymentsByReference` now reads each valid attempt of ours with `payments/get` and judges the whole payment; when that read fails or disagrees with the listing, or the listing disagrees with itself, the outcome stays `unknown`. A listed standing-order payment no longer keeps other checkouts in its window `unknown` for the missing number. Do not use 0.10.0 for checkouts.
  
  `subscribeOnSavedMethod`: a first charge made at once is `ok`. SUMIT words that approval differently from its reads, and it was judged `unknown_outcome`.
  
  `findRecurringByReference`: the standing order carrying the reference is `found` also when the customer has others, canceled ones included; it was `unknown`.
  
  `SumitDocumentProvider`: a listed document's date with no offset is read as Israel time (it was read in the server's zone). Dates with an offset, as every recorded row has, are unchanged.

## 0.10.0

### Minor Changes

- 4ff6914: `@nehorai/payments` is now a **peer** dependency instead of a dependency, with the range `^` the core version released alongside this one (see the release notes of `@nehorai/payments`), so an app installs one copy of the core. Breaking: add `@nehorai/payments` to the app's own `dependencies`, and upgrade every `@nehorai/payments*` package together.
- 3c1d840: `SumitBilling`: SUMIT's hosted billing page, then typed reads and a pinned standing order (design D18, option B; `docs/billing-flow-design.md`). Card data never reaches the app.
  
  - `beginCheckout` opens `/billing/payments/beginredirect/` with our reference as `ExternalIdentifier`, `ExpirationHours` (1–240), one payment (`MaximumPayments: 1`) and `saveCard` (`PreventSavingPaymentMethod` for a one-time purchase). It returns the link, the total and when the page expires. `readCheckoutReturn` reads the `OG-*` return parameters as an untrusted hint.
  - `getPayment` and `findPaymentsByReference` read payments whole and closed against the 2026-12-14 swagger. `checkoutOutcome` judges every attempt on a reference: `paid`, `paid_more_than_once`, `paid_wrong_amount`, `not_paid` (with its declines, from a complete listing), or `unknown`.
  - `subscribeOnSavedMethod` creates the standing order on the first payment's saved card, always pinned with `PaymentMethod: { ID }`, starting today or on `dateStart`. `cancelRecurring` and `findRecurringByReference` complete the subscription.
  - Every answer is read by an iterative strict parser: any depth, no key named twice, ids as exact int64 text, amounts as exact decimals. The envelope and every object are closed. A mutation returns `unknown_outcome` with every id the body named as evidence, unless the answer is a clean judged success or decline. `not_sent` only from fetch's own error around a refused connect or a failed DNS lookup.
  - `SUMIT_BILLING_CAPABILITIES` declare no visibility bound, so `lookupPermitsCreate` never permits a create from these lookups.
  
  The approved-payment path (the return, `payments/get`, the pinned standing order) is still to be recorded live; see `docs/sandbox-checklist.md`.

### Patch Changes

- c4654bd: Typed provider results, additive: `ProviderResult`, `ReadResult` / `MutationResult` (a read is never `not_sent` or `unknown_outcome`; a mutation is never merely `unavailable`), `ProviderError` with `kind`, `retryable`, `providerCode`, `httpStatus` and the `evidence` ids an uncertain outcome is reconciled from, `Listing` with `complete`, a three-valued `Lookup` (`found` / `proven_absent` / `unknown`) and `proven_absent` stamped with `listedFrom` (when its listing was read), `lookupPermitsCreate(lookup, capability, attemptEndedAt)`, which permits a create only from a well-formed `proven_absent` read at least the provider's documented visibility bound (`visibilityBoundSeconds`, null when none) after the attempt ended (rule N2), `ProviderPaymentStatus` and `RecurringStatus` with an explicit `unknown`, `recurringMayBill`, and per-operation capabilities. Existing APIs are unchanged. The adapters are released with it so their peer range accepts this core.
- Updated dependencies [c4654bd]
- Updated dependencies [4ff6914]
- Updated dependencies [a5414e6]
  - @nehorai/payments@0.4.0
