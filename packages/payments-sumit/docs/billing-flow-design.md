# SUMIT billing flow (design D18, option B): adapter design

Status: implemented in `src/billing/` (`SumitBilling`); option B confirmed on 2026-12-15. It
replaces the token client (`SumitTokenPayments`, never published), which is removed. Live
checks: `docs/sandbox-checklist.md` section 1, harness `scripts/sandbox/probe.mjs` (it drives
the built adapter). Swagger: the copy published on 2026-12-14.

## Flow

1. **Checkout** (`/billing/payments/beginredirect/`): SUMIT's hosted billing page. We send the
   customer (`ExternalIdentifier` = our user id, `SearchMode` ExternalIdentifier), the items, our
   checkout reference as `ExternalIdentifier`, `ExpirationHours`, `MaximumPayments: 1` (no
   instalments: the swagger's "Set to 0 to disable payments" does not say whether 0 also
   disables paying, so 1, one payment, is sent), `RedirectURL` and `CancelRedirectURL`. The buyer sees the amount and the items
   and pays on SUMIT's page; we never see card data (SAQ A). All standing orders for one SUMIT customer
   charge that customer's active card (2026-12-16, docs/sandbox-checklist.md). The
   checkout takes a `saveCard` flag: a subscription's first payment saves the card
   (`PreventSavingPaymentMethod` false); a one-time purchase sends
   `PreventSavingPaymentMethod: true`.
2. **Return** (`RedirectURL?OG-CustomerID&OG-PaymentID&OG-ExternalIdentifier`): a hint only. It
   is unsigned and may never arrive (the buyer closes the tab). The app never grants anything
   from it.
3. **Confirmation**: by reading the payment from SUMIT (`payments/get` with the returned id, or a
   lookup by our reference). Only a judged answer grants credits: a valid payment of exactly the
   checkout's amount and currency, for our customer, naming our reference.
4. **Subscription**: `recurring/charge` for that customer with `PaymentMethod: { ID }` set to
   the payment method of the judged valid first payment, and `Date_Start` one period ahead when
   the first period was paid on the checkout page. `PaymentMethod` is never omitted: omitting it
   charges the customer's *active* method, and a later declined attempt makes the declined card
   the active one (live fact below). The 2026-12-14 swagger says of `Typed.PaymentMethod.ID`:
   "When positive, supported operations select/reactivate that saved method".
5. **Cancel**: `recurring/cancel` (`Customer`, `RecurringCustomerItemID`).
6. **Resume** (2026-12-17): finish cancellation and verify terminal status before
   replacing the order. Never use `recurring/update`. Read the active method via
   `/billing/paymentmethods/getforcustomer/` immediately before creation and on retries.
   An old id reactivates that card. An unreadable result waits, an explicit null
   stops the request and alerts. Use a fresh reference ending in `-r1`, `-r2`, etc.
   and the Israel calendar date of paid expiry. Preserve previous ids for review.

## Interface (`SumitBilling`, `src/billing/billing.ts`)

```ts
beginCheckout({ reference, customer, items, currency, redirectUrl, cancelUrl?, expirationHours, saveCard, documentDescription? })
  : Promise<ReadResult<{ redirectUrl: string; amount: SumitMoney; expiresBy: Date }>>  // moves no money; idempotency 'none'
readCheckoutReturn(query: URLSearchParams | string)
  : { paymentId: string | null; customerId: string | null; reference: string | null }  // untrusted hint
getPayment(paymentId)
  : Promise<ReadResult<SumitBillingPayment>>            // the whole payment, read closed
getActivePaymentMethodId(customerId: string)
  : Promise<ReadResult<string | null>>                 // active id for this customer only
getCustomerPageUrl(customerId: string)
  : Promise<ReadResult<string>>                        // hosted customer history and card replacement
findPaymentsByReference(reference, { from, to, maxPages? })
  : Promise<ReadResult<CheckoutPayments>>               // every attempt with our reference, judged
listCheckouts({ from, to, maxPages? })
  : Promise<ReadResult<{ complete: boolean, find(reference, startMs?): Promise<ReadResult<CheckoutPayments>> }>>
checkoutOutcome(listing, expected: SumitMoney, { customerId? })   // pure, on a plain copy
  : paid | paid_more_than_once | paid_wrong_amount | not_paid { listedFrom, declined } | unknown
subscribeOnSavedMethod({ reference, customerId, paymentMethodId, amount, item, dateStart? })
  : Promise<MutationResult<{ recurringItemId: string; customerId: string; payment: SumitBillingPayment | null; documentId: string | null }>>
cancelRecurring({ customerId, recurringItemId })
  : Promise<MutationResult<void>>
findRecurringByReference(reference, { id } | { externalIdentifier })
  : Promise<ReadResult<Lookup<SumitStandingOrder>>>
```

For card replacement, POST `/accounting/customers/getdetailsurl/` with credentials and
numeric `CustomerID` (SUMIT help 5797462, verified 2026-12-17). Redirect only the authenticated
owner to `Data.CustomerHistoryURL`. Never log this bearer link. A missing URL, non-HTTPS
scheme or host outside `sumit.co.il` yields `unavailable`. An unknown customer yields
`rejected` even on HTTP 200. Changing the active method affects every order for that customer.

Ids are strings of digits (int64, never a `Number`); amounts are minor units. `paymentMethodId`
comes from the judged valid first payment (`payment.paymentMethod.id`), never from
`paymentmethods/getforcustomer`. With `dateStart` ahead, `ok` requires that nothing was
charged today (no payment, no document) and exactly one standing order was created; without it,
`ok` requires a valid payment of exactly the amount, on the pinned method when stated.

`checkoutOutcome` judges the listing, not one payment: two valid attempts are
`paid_more_than_once` and a valid attempt of another amount or currency is
`paid_wrong_amount`. An attempt of ours that contradicts itself leaves no money outcome beside it
(any of them may be the real one). Every money outcome needs a listing read to its end in which no row left
unread could be another version of the payments decided on (an unreadable row whose id is
another); otherwise the valid attempts stay candidates of `unknown`, never lost. `paid` and
`not_paid` also need a listing with no payment that may be ours without our reference. `not_paid` is
stamped `listedFrom` (when reading began); SUMIT documents no visibility bound
(`SUMIT_BILLING_CAPABILITIES`), so the app closes a checkout only after its page has expired,
plus a margin (below).

## Checkout batches

The adapter checks the provider and `String(billing.companyId)` before
reading. A mismatch yields `unreadable` and follows the incomplete alert path.
`const judge = await provider.observe(checkouts)` reads the company's listing
from the oldest opening minus one day to the read start plus one day.
Returns pass a one-element array. The sweep claims one checkout at a time,
calls `await judge(checkout)` and commits the result before the next claim.
The observation carries the listing start time.

The pager advances by 1000 only on a full page promising more. If the
sequence is incomplete, each claimed checkout with a strictly later window
start gets a separate listing, timed from that read. The earliest windows
keep the shared evidence. A failed first page yields `unreadable` for all.
A missing page defers manual review of open checkouts. A contradiction on
a fully listed payment can still trigger a hold.

For each checkout, exclude rows proven to be inside the union and strictly
before its own lower bound, including partial rows and duplicate versions.
A separate listing for that window would omit them. A date missing, without
an offset or outside the requested union contradicts the request for every
checkout. Keep such rows as evidence. Check overlap within the retained
rows, evaluate unread rows against each reference and total, then confirm
valid attempts by ID. Renewal scans use the same pager and preserve partial
renewal evidence.

## Requirements carried from review rounds 9 and 10

Transport and reading (all calls):
- One send per call (one-shot body), redirects not followed.
- The whole envelope is judged closed (`Status`, `UserErrorMessage`, `TechnicalErrorDetails`,
  `Data`; swagger `additionalProperties: false`), as is every object below it.
- The body is read by an iterative parser and walked iteratively: any JSON that `JSON.parse`
  accepts is read without throwing, whatever its depth. A sent mutation always returns a result.
- A key named twice, or a number whose text is not exactly the value read, makes the answer
  unclear. Ids are taken from their literal text (int64 beyond 2^53 kept as text), never from a
  rounded `Number`; amounts are compared as decimals.
- Evidence: every id anywhere in the body (every key `ID`, `…ID` or `…IDs` but the card
  holder's `…CitizenID`, at any depth, every occurrence in body order), from the literal text,
  keyed by its path (`Data.Payment.ID`; a key that is not a plain name is quoted, so two paths
  never read alike), for every mutation and under any status. Strings of any length are read
  without a regular expression.
- A mutation's 401/403 is `unauthorized` only when the body says nothing of a call carried out:
  it cannot be JSON and holds none (empty, or a gateway's text with no `{`), or it is a whole
  envelope, all four fields present and in form, stating an error with `Data` null. Anything
  else (Success, cut short, unreadable, data, execution) is `unknown_outcome`, as is a response
  whose status or body cannot be read (its body's evidence is still kept).
- Error messages are for logs: every form of the API key is removed from the error of every
  public method (message, provider code, evidence), and reasons never quote SUMIT's free text, and a body that does not parse is described by its length.
- `not_sent` only for fetch's own error: a real `TypeError` (made by the constructor, not
  inheriting from it) with undici's message "fetch failed", wrapping one not-sent socket error, or
  a real `AggregateError` (plain, or Node's internal subclass, checked live) whose every index,
  up to the array's own `length`, is a not-sent connect or DNS failure. A field that is a getter
  disproves the shape (it is never read). Reading a thrown value never throws out of a sent mutation.

Judgement:
- Closed and positive per endpoint, against the 2026-12-14 swagger; every field has a role.
- Fields read by their documented form, each by its swagger type (dates with a real offset,
  last digits, nullable numbers never `""`, the listed keys of the open `Typed.RecurringItem`);
  payments in any currency the swagger lists (a currency we do not sell in is a wrong amount).
- Every payment is read with its non-nullable `CustomerID` (positive) and `DocumentID` (0 for
  none); without them a row is unreadable.
- A decline is clean only in its recorded form: `Status` a three-digit issuer code other than
  "000", and `StatusDescription` absent or ` (קוד <the same code>)`. Any other text is unclear.
- A payment's `status` is decided in one place (`paymentContradiction`): `succeeded` only for a
  valid payment in the approval form, closed (`Status` "000", an authorization number of
  printable characters, a description absent, ` (קוד 000)` or `מאושר (קוד 000)`); `failed` only for a clean
  decline; `unknown` for anything else, `getPayment` included. SUMIT's own flag is kept as
  `validPayment`. Recorded on an approved payment on 2026-12-15 (checklist section 1).
- `payments/list` shows an approved payment with `AuthNumber` null and `DocumentID` 0 (recorded
  2026-12-15); only `payments/get` states them. So the listing finds the attempts, and each valid
  one of ours is then read with `payments/get` (one more request each) and judged whole. An id
  already listed in versions that differ is not read: it is `unknown` whatever `get` says. When
  the read fails, or differs from the row in any field of `SumitBillingPayment` the row states
  (fields the adapter does not keep, such as the card mask, are not compared), the outcome is
  `unknown`. A
  listed standing-order payment is not called contradictory for the missing number.
- A checkout attempt that contradicts itself, belongs to a standing order, is dated outside the
  window listed (to the digit, past the millisecond), or names another customer than the other
  attempts or than the one the app expects (`checkoutOutcome(listing, amount, { customerId })`)
  keeps the outcome `unknown`.
- A payment without our reference is judged by one question: may it be money paid on this page?
  The page always sends our reference and charges one total. So the payment may be ours only when
  all four hold: it may have moved money (a decline, by any method, with no sign of an approval did
  not); no standing order was billed for it; it shows no identifier, or one that cannot be read or
  that is ours in another case or with spaces around it, or that holds damaged, control or direction
  characters (any other text, Hebrew included, is another system's); and its amount and currency are the checkout's
  total, or cannot be read. The same parts are read on their own from a row that cannot be read
  whole (`unreadRow`), and a part that cannot be read never rules it out. The total is known only
  to the judges, so the listing keeps these rows (`unattributed`, `unread`) and
  `checkoutOutcome` and the core provider apply it. Before 2026-12-16 every such row of the
  company kept every checkout in its window open: one manual charge was enough.
- A page over 1000 rows, a payment listed twice (every version is kept), a row of any checkout,
  read or not, not shown inside the window asked for (dated outside it, or with no instant), or an empty page after one that
  promised more makes the listing incomplete; a page that fails after the first keeps
  what was read, incomplete. The window is read by `Date.prototype.getTime`, never an override.
- Amounts are read in hundredths of the major unit, not capped by what the adapter sells; a
  currency whose amount is not a whole number of hundredths is unreadable.
- A charge today (`subscribeOnSavedMethod` without `dateStart`) is an approval dated between
  sending and the answer (5 minutes of clock difference allowed, UNVERIFIED), carrying our
  reference or none, and listing the standing order created (or no list at all).
- A date with no offset names no instant: it is never inside a window (SUMIT writes `+02:00`).
- Judges re-derive a payment's status from SUMIT's fields; a fact whose stated `status`
  disagrees is `unknown`. Two versions of one payment id that differ keep the outcome open.
- Caller values (checkout items, the listing and options `checkoutOutcome` judges) are read once,
  as a plain copy (`structuredClone`): a Proxy, a function or a class instance cannot be copied
  and is refused. Every listed entry must be a payment fact in form (`factProblem`): a hole, a
  missing or undefined field is never read as "none". An id listed in versions that differ keeps
  every version in view, wherever they sit; a row that could not be read keeps its id
  when that much reads, and may be another version of that payment (of any, when its id cannot be
  read or the row may be ours), so no money outcome is decided on it. A payment's amount of 0 is a
  wrong amount, not a missing one.
- `not_sent` is decided first, on one reading, before the error is described. Every object in
  the chain is shown plain before any field of it is read: not a Proxy (`util.types.isProxy`),
  with an intrinsic prototype or Node's own subclass of one (checked live). Where the runtime
  cannot tell a Proxy, nothing is proven.
- `subscribeOnSavedMethod`'s `dateStart` must be after today in both UTC and Israel; the answer
  must name the customer sent (`CustomerID` is a non-nullable int64).

Core (`lookupPermitsCreate`): own and inherited keys checked, `Date.prototype.getTime.call` on a
copied time, a bound of 0 valid.

## Live facts (test organization, 2026-12-14)

- A declined attempt on the billing page (issuer code 003) leaves a payment with
  `ValidPayment: false`, `DocumentID` 0, and **`ExternalIdentifier` = our reference**: the page
  carries our reference onto the payment, so `payments/list` finds it by reference even when the
  buyer never returns. A card refused on the page as invalid leaves no payment.
- The customer is created, and the declined card is saved on it as its active payment method.
  A saved card is therefore no proof of a payment.
- The page stays payable after a decline, so one reference can carry several attempts.
  Confirmation judges every payment with our reference: at most one valid payment of the exact
  amount and currency; declined ones are expected.
- A declined attempt does not reach `RedirectURL`.
- Quick retries are locked out: after several attempts on one page, SUMIT answered "Too many
  attempts detected, please try again later" (a page or reCAPTCHA rate limit). Before that, two
  submissions hung on SUMIT's spinner and left **nothing** at SUMIT: no payment in
  `payments/list`, no saved card, no return. The page shows no error while it hangs.

- `ExpirationHours` is honoured: a page opened at 20:59:24Z with `ExpirationHours: 1` and never
  paid was payable at 21:59:13Z and, at about 21:59:30Z, redirected to SUMIT's "הדף לא פעיל"
  ("the payment link is no longer valid") page. It left no payment in `payments/list`.

## What the app must handle

- **A checkout with no payment at all** is a normal state, not an error: the buyer closed the
  tab, the page hung, or SUMIT rate-limited them. The pending-checkout UI says the payment was
  not received and offers a new attempt later; it never assumes a charge.
- **The reconcile sweep** looks up every pending checkout by reference
  (`payments/list`, `Payment.ExternalIdentifier`) until the page's `ExpirationHours` has
  passed plus a margin, and closes it as unpaid only when a complete listing over the whole
  window shows no payment with our reference.
- **A late valid payment** on a checkout already closed is reported by the core as its own
  outcome, carrying the payment and the checkout's state (closed unpaid, superseded, already
  paid). Whether to grant or to hold is **app policy**, not the adapter's. Story-creator's
  policy (story-creator `docs/billing/sumit-billing-checkout-app.md`, PR #310): an unpaid
  credit-pack checkout with no other valid payment is granted, keyed on the payment id; a
  superseded checkout, a second valid payment, or a print checkout is held with a refund task.
- **Several payments on one reference**: at most one valid one of the exact amount counts as
  the checkout's payment; a second valid one is reported as such, and the app holds it for a
  refund, never a second grant.
- **One open page per purchase**: a new attempt reuses the open page until it expires, so one
  purchase has one reference; a new page (new reference) only after the old one has expired.

## Open, from the live probes

Answered on 2026-12-15 (checklist section 1): the page closes after a successful payment, and the
approved payment carries our reference, a document, the customer and the saved card.

- The first scheduled charge of an order with `Date_Start` ahead: which card it takes. Answered on
  2026-12-16: the customer's active one. (Creating it
  charges nothing, and a charge at once took the method we named, which was also the customer's active one:
  2026-12-15, checklist section 2.)
- After a later decline makes another card the customer's active one, the standing order still
  charges its pinned method. Answered on 2026-12-16: it does not (`liveRenewalDeclineListed`).
- Which test card the test terminal approves (the published list documents none).
