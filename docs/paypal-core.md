# Story Creator credit packs with PayPal

Use a server-side client for one merchant and environment. Give sandbox and live different merchantAccount values. Keep the account registered and run runDue every five minutes even when the app's sales switch is off. The switch gates new sales. Subscriptions stay on SUMIT.

```ts
import { createPayments, paymentKey } from '@nehorai/payments/core';
import { createPaypalCheckoutProvider, PaypalProvider, type PaypalPage } from '@nehorai/payments-paypal';
import { createSumitCheckoutProvider, type SumitPage } from '@nehorai/payments-sumit';

const paypal = createPaypalCheckoutProvider(
  new PaypalProvider({ clientId, clientSecret, webhookId, environment: 'sandbox' }),
  { merchantAccount: 'story-sandbox' }
);
const sumit = createSumitCheckoutProvider(billing);
const payments = createPayments<SumitPage | PaypalPage>({
  app: 'sc', storage, providers: [sumit, paypal], handlers, refunds: { reversed },
});

const result = await payments.startCheckout({
  account: paypal.account,
  order: { id: orderId, subjectId: userId, kind: 'credit_pack', amountMinor,
    currency: 'ILS', latePayment: 'grant', details: { credits } },
  validForMs: 30 * 60_000,
  page: { returnUrl, cancelUrl, description: 'Credit pack' },
});
```

Keep the existing app prefix and subscription options. Price each order from the server catalog. Use a fresh order id for a new purchase. Redirect only for status `redirect`. Persist the app order id with the buyer's session before redirecting. On return, check ownership, load the checkout and compare the returned PayPal token with the stored order id. A cancel redirect alone proves nothing.

```ts
const checkout = await storage.latestCheckout(orderId);
if (checkout && checkout.order.subjectId === userId && token === checkout.page.providerOrderId) {
  const settlement = await payments.approveReference(checkout.reference, paypal.account, token);
  // Show success only when settlement?.fulfilled is true.
}
```

The return and signed approval both require an authoritative APPROVED read before capture. Only the committed attempt winner sends the request. A crash after the claim can leave a sent attempt. A missing answer leaves an unknown attempt. Continue order reads and review unresolved attempts in the merchant dashboard. For PARTIALLY_REFUNDED and REFUNDED the order read must show completed refund ids and amounts under purchase_units[0].payments.refunds. The first payment write includes those refunds. A full refund closes the checkout as refunded. A partial refund holds it for review. Missing, ambiguous or inconsistent details keep the capture undecided and block delivery until the refund details are available. Checkout reads are ordered by start time. Older responses are ignored. Later reads and signed events reconcile by refund id. Retry an early refund event after the order read establishes payment. Never resend an uncertain capture. A lost create leaves no usable link or bound order id. A fresh start may supersede that opening.

Read the original request text before any JSON middleware. Pass it unchanged with the five transmission headers. The adapter parses the event only after successful verification.

```ts
const outcome = await paypal.handleWebhook(payments, {
  authAlgo: header('paypal-auth-algo'), certUrl: header('paypal-cert-url'),
  transmissionId: header('paypal-transmission-id'), transmissionSig: header('paypal-transmission-sig'),
  transmissionTime: header('paypal-transmission-time'), rawBody: await request.text(),
});
```

Acknowledge handled and ignored events. Return a retryable failure on retry, verification outage or exception. Reject unverified input. Keep delivery idempotent by effect key. Only the fulfil handler grants credits. The reversed handler applies the cumulative recovery target even if delivery is racing.

```ts
const refund = await paypal.refund(payments, {
  paymentKey: paymentKey(paypal.account, captureId), requestId, amountMinor,
  currency: 'ILS', by: operatorId, reason,
});
```

Reuse requestId for the same instruction. Pass the whole remaining amount for a full refund. Check the reversal state even when ok is true. Capture and refund requests ask for `Prefer: return=representation`. If the refund omits its amount, the adapter reads it by refund id. An unverifiable amount keeps the reservation. A matching signed completion records the refund. A terminal FAILED, DENIED or CANCELLED result releases the reservation without recording a refund. For a lost refund response without an id, reconcile the original reservation through payments.refunds.recordProof with dashboard evidence. Record the credit note decision using payments.refunds.recordCreditNote.

Only completed refunds and PAYMENT.CAPTURE.REVERSED move money. For a single disputed capture, RESOLVED_BUYER_FAVOUR releases the hold once a movement on that capture matches amount_refunded or, if absent, the disputed amount. Only movements dated at or after dispute creation can release a hold. An undated order refund counts toward the refunded balance but cannot release a dispute. Each movement can release one hold. The dispute stores the matched movement id. An unmatched resolution remains open and immediately due for review. Check the funding source and transaction ids in PayPal when matching is uncertain. RESOLVED_SELLER_FAVOUR and CANCELED_BY_BUYER release the disputed amount without a loss. Other outcomes require review.

## Owner sandbox checklist

- [ ] Register a sandbox merchant, buyer and webhook id for the same REST app. Enable CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED, PENDING, DECLINED, DENIED, REFUNDED and REVERSED under PAYMENT.CAPTURE, PAYMENT.REFUND.FAILED, and CUSTOMER.DISPUTE.CREATED and RESOLVED.
- [ ] Verify both unit references, amount, currency, approval link and stored order id. Return normally, then repeat with the browser closed after approval. Replay deliveries concurrently with runDue and verify one capture id, one payment and one credit grant.
- [ ] Check invalid signatures, wrong merchant, token mismatch, expired and canceled orders. Verify no capture. Drop the capture response and confirm the next GET recovers it.
- [ ] Compare signed capture custom_id and related order id, refund up link, reversal capture id and dispute transaction and outcome fields with real payloads. Review unsupported outcomes and multi-transaction disputes manually before enabling sales.
- [ ] Issue a partial refund and the remaining balance. Verify dashboard ids, currency, reserved and refunded balances, credit recovery and accounting. Repeat with an external refund, pending completion and failure, reversal, buyer cancellation and both dispute decisions. Replay events out of order.
- [ ] Confirm SUMIT checkout, renewal and keep-alive continue with PayPal sales disabled. Configure separate live credentials, merchant key and webhook id only after sandbox sign-off.
