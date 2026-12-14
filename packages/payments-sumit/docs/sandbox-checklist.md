# SUMIT token flow: sandbox checklist

The token client (`SumitTokenPayments`, design D18) is built from the official swagger
(https://api.sumit.co.il/swagger/v1/swagger.json) and tested against **synthetic** fixtures
(`__tests__/fixtures/sumit-token.ts`). Live answers recorded so far are marked [x] with their
date; the harness is `scripts/sandbox/probe.mjs` (credentials from the environment only,
output redacted). Before any of it reaches
production, the owner runs each item below once in the SUMIT **test organization**, records
the raw request and response, and replaces the matching synthetic fixture with the recording.

Every item names what the code assumes today, and what changes if the answer differs.

Rules for the run:

- Test organization only, test cards only. Never the production company.
- Record full responses (status, body) with the API key removed. Keep each recording under
  `__tests__/fixtures/` with the date, and update the comment at the top of the fixture file.
- An answer that contradicts an assumption is a code change in this package, with a test that
  fails on the old code. It is never patched in an app.

## 1. Tokenize return parameters

Call `beginTokenize({ identifier, redirectUrl })`, complete the hosted page with a test card,
and record the full return URL.

- [x] beginredirect in TokenizeOnly works on the test organization (2026-12-14, its trial had
      ended): HTTP 200, `Status: 0`, `UserErrorMessage` and `TechnicalErrorDetails` null,
      `Data` holds only `RedirectURL`, as the swagger says. The hosted link has the form
      `https://app.sumit.co.il/creditguy/external/tokenize/?companyid=<id>&apipublickey=<key>&redirectid=<uuid>`:
      SUMIT puts the organization's public API key in it, so the link is shareable with the
      buyer but names the organization. A new `redirectid` per call.
- [x] The TokenizeOnly page (Mode 0, title "הצפנת כרטיס") asks for the card number only: no
      expiry, no CVV, no holder id (2026-12-14). So a TokenizeOnly token comes with no expiry
      from the buyer, and `chargeWithToken` requires one (open: design D18, below).
- [x] The ValidateCard page (Mode 2, title "בדיקת כרטיס") asks for the card number, expiry
      ("תוקף כרטיס"), CVV and holder id (2026-12-14). The swagger's other modes, 4 Charge and
      5 Authorize, move money and are not probed.
- [x] ValidateCard return (owner, SUMIT test card, 2026-12-14T20:25:26Z): a GET to the return
      URL with exactly the parameters `valid` ("1"), `result` ("000"), `token`,
      `identifier` (our `Identifier`, returned exactly), `id` (a number, 2756936689) and
      `citizenid` (as typed). **No expiry is returned**: the expiry the buyer typed is not in
      the return URL.
- [ ] TokenizeOnly return: the same parameter names? (Pending: link 6780ba87 opened, not yet
      submitted.)
- [x] A second ValidateCard return (2026-12-14T20:50:39Z) had the same parameter names; the
      token is 36 characters in UUID form.
- [x] The return's `id` is a gateway transaction id (2026-12-14): `/creditguy/gateway/gettransaction/`
      `{ID}`, authenticated with the organization's **public** key (`Core_APIPublicCredentials`;
      the API key is refused), returns `Code` "000", `Amount` 0, `CardPattern`,
      `CardExpiration` (2031-05-01T00:00:00+03:00), `CitizenID` and `CardToken`, which equals
      the returned token. So the expiry a ValidateCard page collected can be read back.
      Note: this read needs only the company id, the public key (in every hosted link) and a
      transaction id; it returns the token, expiry and holder id. Raise with SUMIT.
- [ ] TokenizeOnly (Mode 0) has twice not come back to the return URL (6780ba87, 256c89a6),
      though the owner submitted both. What does the page show after the card number?
- [x] `payments/charge` with the token and **no expiry** is refused before charging: HTTP 200,
      `Status` 1, "Missing CreditCard_ExpirationMonth/CreditCard_ExpirationYear", `Data` null
      (2026-12-14, test terminal; fixtures/sumit-live.ts). The expiry is required.
- [x] With the expiry (05/2031), 1 ILS: a Success with `ValidPayment: false`, `Status` "004"
      (issuer did not approve), `Amount` 1, `Currency` 0, `AuthNumber`, instalment amounts
      and `RecurringCustomerItemIDs` null, `Data.DocumentID`/`DocumentNumber`/
      `DocumentDownloadURL` null and `Payment.DocumentID` 0: no document. Recorded as
      `liveDeclinedCharge`; it is judged `rejected`. The card's last digits were 0772.
- [x] The returned `CreditCard_Token` is the token sent (compared, never printed), in the
      charge answer and in `payments/get`.
- [x] A customer is created even on a decline (`Data.CustomerID`, `Payment.CustomerID`), and
      the card is saved on it with its expiry: `paymentmethods/getforcustomer` returns the
      payment method (same token, last digits, expiry). Inside the charge answer
      `PaymentMethod.CustomerID` is null. (swagger `CardTokenNotNeeded`: saving is the default.)
- [x] Live answers carry two `Typed.Payment` fields the June 2026 swagger copy lacks:
      `ExternalIdentifier` (null) and `DocumentID` (0); the swagger published on 2026-12-14
      lists both. Both are now read (`src/token/answer.ts`); any other unlisted field still
      makes an answer unclear. The other schemas the judgement uses are unchanged there.
- [x] `payments/charge` has no request field that sets `Payment.ExternalIdentifier` (swagger
      2026-12-14); the hosted billing page (`/billing/payments/beginredirect/`) takes an
      `ExternalIdentifier` and returns it as `OG-ExternalIdentifier`.
- [x] The swagger published 2026-12-14 says of `CreditCard_Token`: "expiration is still
      required", as the live refusal above shows.
- [ ] Why did the issuer decline (code 004): the card typed, or the test terminal? Record an
      approved test charge.
- [ ] Design D18 decision (owner): which hosted mode, and where the expiry for
      `chargeWithToken` comes from, since neither page returns it.
- [ ] Does the return carry anything that proves it came from SUMIT (a signature)? If not, the
      app treats every parameter as untrusted: it binds the token to the pending checkout by
      `Identifier`, for the user who owns that checkout, and consumes it once (D18).

Assumed today: nothing. `chargeWithToken` takes `card.{token, expirationMonth, expirationYear,
citizenId?}` from the caller; no return-URL parser exists, and none is written before this item.

## 1b. Hosted billing page (D18 option B)

- [x] `/billing/payments/beginredirect/` answers HTTP 200, Status 0, `Data` = `{ RedirectURL }`;
      the link is `https://pay.sumit.co.il/<org>/a/redirectpayment/?redirectid=<uuid>` (no key in
      it). The page shows a test-terminal banner, the amount, the item with our reference, the
      customer and a card field (2026-12-14).
- [x] A declined attempt (code 003) leaves a payment with `ValidPayment: false`, `DocumentID` 0
      and `ExternalIdentifier` equal to our reference; it is listed by `payments/list`. A card
      refused on the page as invalid leaves no payment. The customer is created and the declined
      card saved on it. The page stays payable after a decline, and the decline does not reach
      `RedirectURL` (2026-12-14). See docs/billing-flow-design.md.
- [x] `ExpirationHours` is honoured: an unpaid page (ExpirationHours 1, opened 20:59:24Z)
      showed "הדף לא פעיל" from about 21:59:30Z, and left no payment (2026-12-14).
- [x] Quick retries are rate-limited ("Too many attempts detected, please try again later");
      two submissions before that hung on the spinner and left nothing at SUMIT: no payment,
      no saved card, no return (2026-12-14).
- [ ] An approved payment on the page: the return parameters, `payments/get`, the document, the
      saved card; does the page stay payable after it?
- [ ] `recurring/charge` with `PaymentMethod: { ID }` (the first payment's method) charges that
      method, not the customer's active one.
- [ ] After a later declined attempt makes another card the customer's active method, the
      standing order still charges its pinned method.
- [ ] Which test cards the test terminal approves: entries 2 (Mastercard ****0772, code 004),
      7 (Visa ****1341, invalid on the page) and 8 (Visa ****4982, code 003) of SUMIT's
      published list all failed (2026-12-14). Asked SUMIT; does the ended trial block approvals?

## 2. 3-D Secure

- [ ] Does the hosted `TokenizeOnly` page perform 3-D Secure (with a 3DS test card)?
- [ ] Does a later `payments/charge` or `recurring/charge` with the token need 3DS again, or
      fail for a card that requires it?

Assumed today: unknown. D18 condition (a) blocks go-live until this is shown.

## 3. Token lifetime and reuse

- [ ] Can one token be charged twice (two `payments/charge` calls)? Record both responses.
- [ ] Does a token expire? After how long? What does a charge with an expired token return
      (Status, `UserErrorMessage`, `Payment.ValidPayment`)?
- [ ] After `recurring/charge`, are the renewals charged by SUMIT from its own stored card,
      with no further token from us?

Assumed today: nothing about reuse or lifetime; the swagger documents neither. The app consumes
each token once (D18), so reuse is never relied on.

## 4. Abandoned page

- [x] The hosted link expires on a timer, not on use (2026-12-14): link 31939906 (created
      20:09:35Z, opened, never submitted) was valid at about 4 minutes and showed
      "הקישור פג תוקף, לא ניתן להמשיך." at 20:26:26Z (about 17 minutes); link 5779bcf0 expired
      the same way. The swagger documents no expiry, so rule N32 ("no hosted-link expiry")
      does not hold: `beginTokenize` still returns no `expiresAt`, because the exact bound
      is not documented (it is between 4 and 17 minutes). Open: the exact bound.
- [ ] Is there a length limit on `RedirectURL` or `Identifier`? (None is documented.)
- [ ] Open `beginTokenize`, then abandon the page. A day later, does SUMIT keep any record
      (customer, payment method, document)? Does anything appear in `payments/list`?
      Started 2026-12-14T20:09Z: redirectid 31939906-973a-4e20-8d68-a0767f7fbb23 opened and left
      at the card-number step. `payments/list` for 2026-12-01..16 was empty before it.

Assumed today: `beginTokenize` moves no money and is safe to repeat (`idempotency: 'none'`).

## 5. Status enums

- [ ] `recurring/listforcustomer`: is `Status` serialized as the number or the name?
      Record one item in each reachable state: 0 Active, 1 Cancelled, 3
      DisabledFailedBillingPayment, 11 GracePeriod, 12 PendingForFirstPayment, 13
      CancelledByCustomer, 14 PendingRetry (9 FinishedExpired if reachable).
- [ ] Is a canceled item listed when `IncludeInactive` is true? (A live check without it,
      2026-06-17, showed canceled items dropped.)
- [ ] `Payment.Currency` and the envelope `Status`: number or name?

Assumed today: both forms are accepted; any other value maps to `unknown`
(`src/token/status.ts`). If canceled items are not listed even with `IncludeInactive`,
`findRecurringByReference` cannot tell "canceled" from "never created", which matters only for
an item that is already canceled.

## 6. Lost-response reconciliation

For each money call, simulate a lost response (send the call, drop the connection before
reading the response, for example with a proxy), then reconcile. The rules the lookups follow
until then are in `src/token/evidence.ts`: only a positive echo of our reference proves an
object ours, and only a field with verified meaning rules one out.

- [ ] `payments/charge`: the official `Typed.Payment` schema has no field that returns a
      reference we send. Does any payment field or any other endpoint return our
      `Items[].Description` (for example the document's lines)? Until one does,
      `findPaymentByReference` never returns `found`, and proves absence only from a complete,
      empty window: a lost charge in a window with any payment becomes an operator hold.
- [ ] `accounting/documents/list` (or the document a charge makes): does a document's line carry
      our `Items[].Description`, and does the document name its payment? If so, it could prove
      a charge ours by reference; record the field names from the swagger first.
- [ ] A declined charge: are `DocumentID` and `DocumentNumber` 0 (or absent), and is
      `DocumentDownloadURL` null? (Today any document id, number or link on a decline makes it
      `unknown_outcome`: something was created.)
- [ ] `Payment.PaymentMethod`: is `Type` 1 (CreditCard) for a token charge, as the number or the
      name, and is its `CustomerID` the payment's customer? (Today a valid payment must state
      `Type` credit card and at least one customer id, all naming one customer; otherwise it is
      `unknown_outcome`.)
- [ ] Does a valid charge carry `FirstPaymentAmount` / `NonFirstPaymentAmount`, and with what
      values when no instalments were asked for? (Today a first instalment other than the whole
      amount, or any later instalment, is `unknown_outcome`.)
- [ ] Does a decline carry an `AuthNumber`? (Today a decline with one is `unknown_outcome`.)
- [ ] Does a decline carry a positive `Payment.ID`, on both money calls? (Today a decline
      without one is `unknown_outcome`.)
- [ ] On a successful `recurring/charge`, is `Payment.RecurringCustomerItemIDs` absent, or
      the one created id? (Today an explicit empty list there is `unknown_outcome`.)
- [ ] Do the answers ever carry a field the swagger does not list? (Today any field outside the
      endpoint's schema is `unknown_outcome`, since the schemas say `additionalProperties:
      false`.)
- [ ] Does SUMIT ever answer these calls with an HTTP status other than 200 and a body? (Today only
      200 is a final answer; any other status is `unknown_outcome` for a money call.)
- [ ] Is the `PaymentMethod.CreditCard_Token` a charge returns the token sent, or a new one?
      (Today another token, or another expiry, is `unknown_outcome`: if SUMIT returns a new
      token, every charge becomes an operator hold until this rule changes.)
- [ ] Does a declined payment report its `Amount` and `Currency`? (Today a decline is
      `rejected` only when both equal what was sent; otherwise `unknown_outcome`.)
- [x] The request body is a one-shot stream (sent chunked), so Node's fetch cannot send it twice
      (it replays a buffered body after HTTP 421). SUMIT accepts it: beginredirect answered
      HTTP 200, Status 0 (2026-12-14).
- [ ] Which payment fields can rule a payment out once their meaning is recorded here: the
      amount with `VATIncluded: true` (section 8), the currency, `CustomerID` for a customer
      matched by `ExternalIdentifier` (always the same customer, or sometimes a new one)?
- [ ] `payments/list` paging: is `StartIndex` a row offset, how many rows does a page hold, and
      can a page be short before the last? (Today the next `StartIndex` is the rows received so
      far, and an empty page that promises more ends the listing as incomplete.)
- [ ] `payments/list` window: which time zone do `Date_From` / `Date_To` use?
- [ ] `recurring/charge`: is our reference (`ChargeRecurringItem.Description`) returned unchanged
      as the item's `Description` by `listforcustomer`, for every item? (Today an item with
      another description is never ruled out: one echo does not prove another item kept its
      description. Once verified, the rule in `src/token/evidence.ts` may change, with a test
      that fails on the old rule.)
- [ ] How long after the call do the payment and the standing order appear in the listings?
      (No bound is documented, rule N2.)
- [ ] What does `listforcustomer` return for an `ExternalIdentifier` that has no customer
      (BusinessError text)? Today that is `rejected`, never absence.

## 7. Declines and errors

- [ ] A declined card on `payments/charge`: is it `Status` Success with `ValidPayment: false`,
      or a BusinessError? Record both if both occur.
- [ ] A declined first payment on `recurring/charge`: does it still create a standing order
      (`RecurringCustomerItemIDs` or `Payment.RecurringCustomerItemIDs` non-empty, or an item in
      `listforcustomer`)? Is `RecurringCustomerItemIDs` an explicit empty list on a decline, or
      absent? (Today only an explicit empty list, with no ids on the payment, is `rejected`; an
      absent or null list is `unknown_outcome`.)
- [ ] Is a BusinessError ever returned after money moved, and which BusinessErrors on a money
      call prove nothing was applied? (Today every BusinessError on a money call is
      `unknown_outcome`; on a read it is `rejected`.)
- [ ] Which socket errors does a refused or unresolvable SUMIT host produce on the deployed
      runtime? (Today `not_sent` needs `getaddrinfo` with ENOTFOUND / EAI_AGAIN, or `connect`
      with ECONNREFUSED / EHOSTUNREACH / ENETUNREACH, on every address tried; checked on Node
      22.19.)
- [ ] Does any endpoint answer with a redirect (3xx)? Redirects are not followed; a money call
      that gets one is `unknown_outcome`.
- [ ] Invalid credentials: HTTP 401/403, or a 200 with BusinessError/TechnicalError?

## 8. Amounts and VAT

- [ ] With `VATIncluded: true` (always sent), is `Payment.Amount` the amount charged (the
      `UnitPrice` sent)? A valid payment of any other amount or currency is `unknown_outcome`.
- [ ] USD and EUR: `UnitPrice` and `Currency` as sent, and `Payment.Currency` as returned.

Recording each answer here, with the date, closes the item.
