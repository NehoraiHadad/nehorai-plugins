# SUMIT billing flow (design D18, option B): adapter design

Status: DRAFT, not implemented. The interface below is a proposal: it does not change the
published `SumitTokenPayments` interface until the coordinator confirms option B from the live
probes (`docs/sandbox-checklist.md`, `scripts/sandbox/probe.mjs billing | recurring-saved |
recurring-cancel`). Swagger: the copy published on 2026-12-14.

## Flow

1. **Checkout** (`/billing/payments/beginredirect/`): SUMIT's hosted billing page. We send the
   customer (`ExternalIdentifier` = our user id, `SearchMode` ExternalIdentifier), the items, our
   checkout reference as `ExternalIdentifier`, `ExpirationHours`, `MaximumPayments: 0` (no
   instalments), `RedirectURL` and `CancelRedirectURL`. The buyer sees the amount and the items
   and pays on SUMIT's page; we never see card data (SAQ A). By default the card is saved on
   the customer (`PreventSavingPaymentMethod` false).
2. **Return** (`RedirectURL?OG-CustomerID&OG-PaymentID&OG-ExternalIdentifier`): a hint only. It
   is unsigned and may never arrive (the buyer closes the tab). The app never grants anything
   from it.
3. **Confirmation**: by reading the payment from SUMIT (`payments/get` with the returned id, or a
   lookup by our reference). Only a judged answer grants credits: a valid payment of exactly the
   checkout's amount and currency, for our customer, naming our reference.
4. **Subscription**: `recurring/charge` for that customer with `PaymentMethod` omitted (the
   customer's saved card, swagger "Leave this empty to use the customer payment method") and
   `Date_Start` one period ahead when the first period was paid on the checkout page.
5. **Cancel**: `recurring/cancel` (`Customer`, `RecurringCustomerItemID`).

## Proposed interface

```ts
beginCheckout({ reference, customer, items, currency, redirectUrl, cancelUrl, expirationHours })
  : Promise<ReadResult<{ redirectUrl: string }>>        // moves no money; idempotency 'none'
readCheckoutReturn(params: URLSearchParams)
  : { paymentId: string | null; customerId: string | null; reference: string | null }  // untrusted hint
getPayment(paymentId)
  : Promise<ReadResult<SumitPayment>>                   // judged read (see Judgement)
findPaymentByReference(reference, window)
  : Promise<ReadResult<Lookup<SumitPayment>>>           // found on Payment.ExternalIdentifier echo, if verified
subscribeWithSavedCard({ reference, customerId, amount, item, dateStart })
  : Promise<MutationResult<{ recurringItemId: string; payment: SumitPayment | null; documentId: string | null }>>
cancelRecurring({ customerId, recurringItemId })
  : Promise<MutationResult<void>>
findRecurringByReference(reference, customer)          // unchanged
```

`subscribeWithSavedCard` with a future `Date_Start` may charge nothing today: its `ok` must then
not require a payment (open: what SUMIT answers, probe step 3).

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
- Evidence: every id in every occurrence of every key, from the literal text, under any status;
  a 401/403 body that shows execution (a valid payment, an authorization number, a document) is
  `unknown_outcome` even without a readable id.
- `not_sent` only for fetch's own `TypeError` wrapping a socket error, or a real `AggregateError`
  (checked by prototype) whose every index is a not-sent connect or DNS failure.

Judgement:
- Closed and positive per endpoint, against the 2026-12-14 swagger; every field has a role.
- Fields read by their documented form where they decide anything (dates, last digits, strings).
- A decline whose `Status`/`StatusDescription` reads as approval is unclear.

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

## Open, from the live probes

- Does the page stay payable after a successful payment (a second charge on one reference)?
- Can `findPaymentByReference` return `found` on an exact `Payment.ExternalIdentifier` echo?
  (A billing-page payment echoes it; a token charge does not.)
- `payments/get` after a paid page: `ValidPayment`, document, customer, saved card and expiry.
- `recurring/charge` with `PaymentMethod` omitted and `Date_Start` ahead: charged today or not,
  the item's status, the answer's shape (`Payment` null?).
- An abandoned page after `ExpirationHours`: anything in `payments/list`?
- Which test card the test terminal approves (the published list documents none).
