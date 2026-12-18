import { paymentKey, type ProviderAccount, type ReversalProof } from '@nehorai/payments/core';
import { z } from 'zod';
import type { PaypalRuntime } from './core-refund.js';
import type { PaypalProvider } from './paypal-provider.js';
import { PAYPAL_FAILED_REFUND_STATUSES, PAYPAL_WEBHOOK_EVENT_MAP, readPaypalMoney, type PaypalWebhookVerifyParams } from './paypal-types.js';

const id = z.string().min(1);
const amount = z.object({ currency_code: id, value: id });
const envelope = z.object({ id, event_type: id, create_time: id.optional(), resource: z.record(z.unknown()) });
const purchase = z.object({ id, purchase_units: z.tuple([z.object({ custom_id: id, reference_id: id })]) });
const capture = z.object({
  custom_id: id.optional(),
  supplementary_data: z.object({ related_ids: z.object({ order_id: id }) }).optional(),
});
const refund = z.object({
  id, amount, status: id.optional(), create_time: id.optional(),
  links: z.array(z.object({ rel: id, href: id })).optional(),
});
const dispute = z.object({
  dispute_id: id, dispute_amount: amount, create_time: id.optional(),
  disputed_transactions: z.tuple([z.object({ seller_transaction_id: id })]),
  dispute_outcome: z.object({ outcome_code: id, amount_refunded: amount.optional() }).optional(),
});

export async function webhook(
  client: PaypalProvider, account: ProviderAccount, runtime: PaypalRuntime, params: PaypalWebhookVerifyParams, now: () => number
): Promise<'handled' | 'ignored' | 'retry' | 'unverified'> {
  const signed = { ...params };
  if (!await client.verifyWebhookSignature(signed)) return 'unverified';
  let body: unknown;
  try {
    body = JSON.parse(signed.rawBody);
  } catch {
    return 'ignored';
  }
  const parsed = envelope.safeParse(body);
  if (!parsed.success) return 'ignored';
  const { event_type: type, resource, create_time, id: eventId } = parsed.data;
  if (type === 'CHECKOUT.ORDER.APPROVED') {
    const orderId = id.safeParse(resource.id);
    if (!orderId.success) return 'ignored';
    const detail = resource.purchase_units === undefined ? (await client.getPayment(orderId.data)).order : resource;
    const order = purchase.safeParse(detail);
    if (!order.success || order.data.id !== orderId.data) return 'retry';
    const [unit] = order.data.purchase_units;
    if (unit.custom_id !== unit.reference_id) return 'ignored';
    const result = await runtime.approveReference(unit.custom_id, account, order.data.id);
    if (!result) return 'ignored';
    const { checkout } = result;
    if (checkout.state === 'open' && checkout.page.expiresAtMs > now() && !checkout.payments.length) return 'retry';
    return checkout.lastReadComplete ? 'handled' : 'retry';
  }

  const normalized = PAYPAL_WEBHOOK_EVENT_MAP[type];
  if (normalized === 'payment.succeeded' || normalized === 'payment.failed' || type === 'PAYMENT.CAPTURE.PENDING') {
    const event = capture.safeParse(resource);
    if (!event.success) return 'retry';
    const orderId = event.data.supplementary_data?.related_ids.order_id;
    let reference = event.data.custom_id;
    if (!reference && orderId) {
      const result = await client.getPayment(orderId);
      if (result.order?.id !== orderId) return 'retry';
      reference = result.order.purchase_units?.[0]?.custom_id;
    }
    if (!reference) return 'retry';
    const result = await runtime.settleReference(reference, account, orderId);
    if (!result) return 'ignored';
    return result.checkout.lastReadComplete ? 'handled' : 'retry';
  }

  const effectiveAtMs = Date.parse(create_time ?? '');
  const proof = (reference: string, value: NonNullable<ReturnType<typeof readPaypalMoney>>): ReversalProof =>
    ({ ...value, by: 'paypal', effectiveAtMs, reference, evidence: eventId });
  const { refunds } = runtime;
  if (normalized === 'payment.refunded' || normalized === 'refund.failed') {
    const event = refund.safeParse(resource);
    if (!event.success) return 'retry';
    const value = readPaypalMoney(event.data.amount);
    if (!value) return 'retry';
    if (type === 'PAYMENT.CAPTURE.REVERSED') {
      const result = await refunds.recordChargeback(paymentKey(account, event.data.id), 'lost', proof(event.data.id, value));
      return result.ok ? 'handled' : 'retry';
    }
    const { status } = event.data;
    const failed = PAYPAL_FAILED_REFUND_STATUSES.some(value => value === status)
      || (normalized === 'refund.failed' && status === undefined);
    if (!failed && (normalized === 'refund.failed' || status !== 'COMPLETED')) return 'retry';
    const up = event.data.links?.find(link => link.rel === 'up');
    const captureId = up?.href.match(/\/v2\/payments\/captures\/([\w-]+)$/)?.[1];
    if (!captureId) return 'retry';
    const result = await refunds.recordExternalRefund(
      paymentKey(account, captureId), {
        ...proof(event.data.id, value), effectiveAtMs: Date.parse(event.data.create_time ?? create_time ?? ''),
      }, failed ? 'failed' : 'proven'
    );
    return result.ok ? 'handled' : 'retry';
  }

  if (type === 'CUSTOMER.DISPUTE.CREATED' || type === 'CUSTOMER.DISPUTE.RESOLVED') {
    const event = dispute.safeParse(resource);
    if (!event.success) return 'retry';
    const value = readPaypalMoney(event.data.dispute_amount);
    const outcome = event.data.dispute_outcome?.outcome_code;
    const state = type === 'CUSTOMER.DISPUTE.CREATED' ? 'open'
      : outcome === 'RESOLVED_SELLER_FAVOUR' || outcome === 'CANCELED_BY_BUYER' ? 'seller'
      : outcome === 'RESOLVED_BUYER_FAVOUR' ? 'buyer' : null;
    if (!value || !state) return 'retry';
    const key = paymentKey(account, event.data.disputed_transactions[0].seller_transaction_id);
    const returned = event.data.dispute_outcome?.amount_refunded;
    const expected = readPaypalMoney(returned);
    if (returned && expected?.currency !== value.currency) return 'retry';
    const evidence = proof(event.data.dispute_id, value);
    if (event.data.create_time) evidence.effectiveAtMs = Date.parse(event.data.create_time);
    const result = await refunds.recordDispute(key, state, evidence, expected?.amountMinor);
    return result.ok ? 'handled' : 'retry';
  }
  return 'ignored';
}
