# SUMIT billing flow: sandbox checklist

The billing client (`SumitBilling`, design D18 option B, `docs/billing-flow-design.md`) is built
from the swagger published on 2026-12-14 (https://api.sumit.co.il/swagger/v1/swagger.json) and
tested against recorded answers (`__tests__/fixtures/sumit-live.ts`) and synthetic ones built
from them (`__tests__/fixtures/sumit-billing.ts`). Live answers recorded so far are marked [x]
with their date. The harness is `scripts/sandbox/probe.mjs`: it drives the built adapter, takes
credentials from the environment only, and redacts its output. Before any of it reaches
production, the owner runs each open item once in the SUMIT **test organization**, records the
raw request and response, and replaces the matching synthetic fixture with the recording.

Every item names what the code assumes today, and what changes if the answer differs.

Rules for the run:

- Test organization only, test cards only. Never the production company.
- Card data is typed by the owner on SUMIT's page, never by a script or an agent.
- Record full responses (status, body) with the API key removed. Keep each recording under
  `__tests__/fixtures/` with the date, and update the comment at the top of the fixture file.
- An answer that contradicts an assumption is a code change in this package, with a test that
  fails on the old code. It is never patched in an app.

## 1. Hosted billing page (`beginCheckout`)

- [x] `/billing/payments/beginredirect/` answers HTTP 200, Status 0, `Data` = `{ RedirectURL }`;
      the link is `https://pay.sumit.co.il/<org>/a/redirectpayment/?redirectid=<uuid>` (no key
      in it). The page shows a test-terminal banner, the amount, the item with our reference,
      the customer and a card field (2026-12-14; `liveBeginRedirect`).
- [x] The request body is a one-shot stream (sent chunked), so Node's fetch cannot send it twice
      (it replays a buffered body after HTTP 421). SUMIT accepts it (2026-12-14).
- [x] A declined attempt (code 003) leaves a payment with `ValidPayment: false`, `DocumentID` 0
      and `ExternalIdentifier` equal to our reference; `payments/list` lists it
      (`liveBillingDecline`, `livePaymentsList`). A card refused on the page as invalid leaves
      no payment. The customer is created and the declined card saved on it as its active
      method. The page stays payable after a decline, and a decline does not reach
      `RedirectURL` (2026-12-14).
- [x] `ExpirationHours` is honoured: an unpaid page (ExpirationHours 1, opened 20:59:24Z)
      showed "הדף לא פעיל" from about 21:59:30Z and left no payment (2026-12-14).
- [x] Quick retries are rate-limited ("Too many attempts detected, please try again later").
      Two submissions before that hung on the spinner and left nothing at SUMIT: no payment,
      no saved card, no return; `payments/list` was read every minute from 21:57 to 22:07Z
      (2026-12-14).
- [x] `findPaymentsByReference` + `checkoutOutcome`, run live by the harness (`confirm`) on
      2026-12-15: the declined page is `not_paid` with its one decline (2756977053, code 003,
      method 2756977052); the expired page is `not_paid` with nothing; both listings complete
      and readable.
- [x] An approved payment on the page (2757603165, 1 ILS, card ****9154, 2026-12-15 06:56:59Z):
      it carries our reference in `ExternalIdentifier`, has a document, and its card is saved on
      the customer with its expiry, under the payment's own `PaymentMethod.ID`. The return carries
      `OG-PaymentID`, `OG-CustomerID`, `OG-ExternalIdentifier`, `OG-PaymentType` and
      `OG-DocumentNumber` (`liveBillingApproval`, `liveCheckoutReturn`).
- [x] `payments/list` leaves out the `AuthNumber` (null) and `DocumentID` (0) of an approved
      payment that `payments/get` states (2026-12-15, 2 and 13 minutes after the payment, so not a
      lag of minutes; the adapter is right either way;
      `livePaidPaymentsList`). 0.10.0 judged the row alone, so it never reached `paid`.
- [x] `payments/list` states `RecurringCustomerItemIDs` of a standing order's first payment, so it
      does not hold a checkout in its window; `payments/get` leaves it null (2026-12-15, 2758875795;
      `liveRecurringPaymentListed`, `liveRecurringPaymentWhole`). A renewal is therefore linked to
      its standing order from the listing, never from `getPayment`. A scheduled renewal is not
      recorded yet (section 2).
- [x] The approval form of a valid payment: `Status` "000", `StatusDescription` ` (קוד 000)` and
      an `AuthNumber`, in `payments/get` (2026-12-15). `recurring/charge` words it `מאושר (קוד 000)` (section 2).
      The adapter grants only on these two, or when the description is absent beside the
      other two.
- [x] The `Date` of a payment carries its offset (`+02:00`, Israel), to the second; the approved one
      is 2 seconds before its return reached us (2026-12-15).
- [x] The page closes after a successful payment: opened again 13 minutes later, with days left to
      its expiry, it shows "הדף לא פעיל" (2026-12-15). Two submissions at the same moment, from two
      tabs, are not tested; two valid payments on one reference are `paid_more_than_once`.
- [ ] Which test cards the test terminal approves: entries 2 (Mastercard ****0772, code 004),
      7 (Visa ****1341, invalid on the page), 8 (Visa ****4982, code 003), 5 (****9154, hung)
      and 11 (****8378, hung, entered with an expired date) of SUMIT's published list all
      failed (2026-12-14). A payment on ****9154 was approved on 2026-12-15. SUMIT documents no
      approving card.
- [ ] Is there a length limit on `RedirectURL` or `ExternalIdentifier`? (None is documented.)
- [x] `payments/list` filters `Date_From`/`Date_To` on `Payment.Date` as instants: the payment dated
      08:56:59+02:00 is listed for 06:50-07:00Z, and not for 06:00-06:30Z or 08:50-09:00Z
      (2026-12-15). A row dated outside the window makes the listing incomplete.
- [ ] Verify an authenticated `payments/list` with identical `Date_From` and
      `Date_To` and `StartIndex: 0` succeeds on the test company. This is the
      single-page idle-key check. Confirm the key's last-use date advances.
- [ ] Does the return carry anything that proves it came from SUMIT (a signature)? Today it is
      a hint only: nothing is granted from it, only from a judged read.

Assumed today: `beginCheckout` moves no money and is safe to repeat (`idempotency: 'none'`);
`MaximumPayments: 1` is one payment with no instalments.

## 2. Standing order (`subscribeOnSavedMethod`, `cancelRecurring`)

- [x] A charge's `Payment.Date` against our clock: 0.4 seconds after sending, within the call
      (2026-12-15). The adapter allows 5 minutes either side (`CLOCK_SKEW_MS`).

- [x] `recurring/charge` with `PaymentMethod: { ID }` and a later `Date_Start` (the next day):
      nothing charged (`Payment` and `DocumentID` null), one id in `RecurringCustomerItemIDs`,
      the item listed with status 12 (2026-12-15, item 2758875622; `liveRecurringLater`). Harness:
      `subscribe <customerId> <paymentMethodId> <YYYY-MM-DD>`.
- [x] That item's first scheduled charge (2026-12-16, 07:05:03+02:00, payment 2767632180): on its
      `Date_Start`, on ****4982, declined with code 003. `payments/list` names the standing order on
      it and `payments/get` does not (`liveRenewalDeclineListed`). After that one decline the item
      has status 3 and its `Date_NextBilling` is unchanged. A scheduled approval is not recorded.
- [x] A new card replaces the active one: after the approval on ****9154, `getforcustomer` shows it
      alone, with `InactivePaymentMethods` null; the declined ****4982, active the day before, is
      not shown at all (2026-12-15).
- [x] **It does not keep the method it was created with.** Created on 2757603145 (****9154); a later
      declined attempt made 2756977052 (****4982) the customer's active card, and the scheduled
      charge ran on that one (2026-12-16). So any declined attempt on the same customer can break
      a subscription: new ones must not launch on a customer shared with other checkouts.
- [x] Without `Date_Start`: charged at once, a valid payment of the amount on the method we
      named (also the customer's active one, so this does not show which of the two decided),
      with the one created id in `Payment.RecurringCustomerItemIDs`; the document's id is beside the
      payment, whose own `DocumentID` is 0 (2026-12-15, item 2758875796; `liveRecurringToday`).
      Its `StatusDescription` is `מאושר (קוד 000)`, not the ` (קוד 000)` the reads show: 0.10.0
      judged that charge `unknown_outcome`.
- [ ] A declined first payment: is `RecurringCustomerItemIDs` an explicit empty list, and no
      item created? (Today only an explicit `[]` with no document is `rejected`.) The approval carries
      a word before its code here, so a decline may too; worded that way it is `unknown_outcome`
      until recorded.
- [x] `recurring/cancel` answers with empty `Data`, and the item is listed at once with status 1
      under `IncludeInactive: true`; its `Date_NextBilling` stays (2026-12-15). Harness: `cancel <customerId> <recurringItemId>`.
- [x] `recurring/listforcustomer` and `paymentmethods/getforcustomer` find the customer by our own
      `ExternalIdentifier` with `SearchMode` 2, as by ID (2026-12-15; `liveRecurringEmpty`).
- [x] `recurring/listforcustomer` returns our reference (`Description`) unchanged, on both items and
      after the cancel (2026-12-15; `liveOrdersListed`). The one item that carries it is `found`,
      whatever else is listed. Without it, any other item keeps the answer `unknown`: a person may
      have edited a description in SUMIT.

- [x] 2026-12-17. Treat `recurring/cancel` as final. We never use `recurring/update`.
  Creating with an old `PaymentMethod.ID` reactivates that card. Before resuming,
  POST `/billing/paymentmethods/getforcustomer/` with `{ Customer: { ID }, IncludeInactive: false }`.
  Data has `PaymentMethod` (an object with ID, CustomerID, CreditCard_* and DirectDebit_*
  fields and Type 1, or null) and `InactivePaymentMethods: null`. Unknown customer 1
  returns Data null, Status 1 and UserErrorMessage "Invalid Customer ID: 1".
  Never record this raw response. It contains card tokens and a citizen id. Use only
  synthetic fixtures and retain only the method id after matching the customer.

## 3. 3-D Secure

- [ ] Does the hosted billing page perform 3-D Secure (with a 3DS test card)? On the approved
      payment (****9154, 2026-12-15) the payer saw no challenge on the test terminal, and no field
      of the payment or the return mentions one. The live terminal is unverified.
- [ ] Does a later `recurring/charge` on the saved method need 3DS again, or fail for a card
      that requires it?

Assumed today: unknown. D18 condition (a) blocks go-live until this is shown.

## 4. Status enums

- [ ] `recurring/listforcustomer`: record one item in each reachable state: 0 Active,
      1 Cancelled, 3 DisabledFailedBillingPayment, 11 GracePeriod, 12 PendingForFirstPayment,
      13 CancelledByCustomer, 14 PendingRetry (9 FinishedExpired if reachable).
- [x] The envelope `Status` and `Payment.Currency` are integers (2026-12-14). The swagger
      types every enum as an integer; any other form is unreadable.

## 5. Lost-response reconciliation

For each money call, simulate a lost response (send the call, drop the connection before
reading the response, for example with a proxy), then reconcile.

- [ ] `recurring/charge` lost: how long after the call does the item appear? It was in
      the listing read right after the answer (2026-12-15); no bound is documented (rule N2).
- [x] `payments/list` window: UTC ISO text is read as the instant it names (2026-12-15, section 1).
- [ ] `payments/list` paging: is a page always 1000 rows, and can a page be short before the
      last? (Swagger: "Add 1000 to StartIndex". Today a short page that promises more makes the
      listing incomplete.)
- [ ] Do the answers ever carry a field the swagger does not list? (Today any such field makes
      the answer unclear: the schemas say `additionalProperties: false`.)
- [ ] What does `listforcustomer` return for a customer that does not exist (BusinessError
      text)? Today that is `rejected`, never absence.

## 6. Declines and errors

- [x] A decline's text (2026-12-14, codes 003 and 004): `Status` the issuer code,
      `StatusDescription` ` (קוד <code>)`. Only this form is a clean decline today.
- [ ] Other decline texts: record each code and description the test terminal produces (invalid
      card, expired card, CVV, 3DS failure). Each unrecorded form is `unknown_outcome` until then.

- [ ] Is a BusinessError ever returned after money moved, and which BusinessErrors on a money
      call prove nothing was applied? (Today every BusinessError on a money call is
      `unknown_outcome`; on a read it is `rejected`.)
- [ ] Which socket errors does a refused or unresolvable SUMIT host produce on the deployed
      runtime? (Today `not_sent` needs `getaddrinfo` with ENOTFOUND / EAI_AGAIN, or `connect`
      with ECONNREFUSED / EHOSTUNREACH / ENETUNREACH, on every address tried; Node 22.19.)
- [ ] Does any endpoint answer with a redirect (3xx), or any status but 200 with a body? (Today
      only 200 is a final answer; a money call that gets anything else is `unknown_outcome`.)
- [ ] Invalid credentials: HTTP 401/403, or a 200 with BusinessError/TechnicalError?

## 7. Amounts and VAT

- [ ] With `VATIncluded: true` (always sent), is `Payment.Amount` the amount charged? A valid
      payment of any other amount or currency is `paid_wrong_amount` (checkout) or
      `unknown_outcome` (standing order).
- [ ] USD and EUR: `UnitPrice` and `Currency` as sent, and `Payment.Currency` as returned.

## Retired: the token flow (2026-12-14)

The token client (`SumitTokenPayments`: TokenizeOnly page, then `payments/charge` with the token)
was replaced by option B before it was published. What its probes showed, and why it was
dropped: TokenizeOnly asks for the card number only and twice never returned; `payments/charge`
with a token requires the expiry, which no hosted page returns to the app; and no token-charge
field carries our reference, so a lost charge could never be found. The recordings are in git
history (`fixtures/sumit-token.ts`, removed with the client); two of them remain in
`fixtures/sumit-live.ts` as payment shapes (`liveTokenDecline`, `livePaymentsGet`).

Recording each answer here, with the date, closes the item.
