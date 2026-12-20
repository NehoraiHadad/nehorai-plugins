import { createHash } from 'node:crypto';
import type { ProviderAccount, ProviderEventInput } from '@nehorai/payments/core';
import type { PaypalProvider } from './paypal-provider.js';
import { readPaypalMoney, type CoreWebhookParams, type PaypalMoney } from './paypal-types.js';

export interface PaypalRuntime {
  ingestProviderEvent(input: ProviderEventInput): Promise<boolean>;
  observeReference(reference: unknown, account: ProviderAccount, orderId: string): Promise<unknown>;
  approveReference(reference: unknown, account: ProviderAccount, orderId: string): Promise<unknown>;
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const list = (value: unknown) => (Array.isArray(value) ? value.map(object) : []);
const id = (value: unknown) => (typeof value === 'string' && /^[a-zA-Z0-9._-]{1,255}$/.test(value) ? value : undefined);

function map(raw: string, account: ProviderAccount): ProviderEventInput | null {
  let event: Record<string, unknown> = {};
  try {
    event = object(JSON.parse(raw));
  } catch {
    /* retain the verified body digest */
  }
  const r = object(event.resource);
  const transactions = list(r.disputed_transactions);
  const merchants = [
    event.merchant_id,
    r.merchant_id,
    object(r.payee).merchant_id,
    object(r.seller).merchant_id,
    ...list(r.purchase_units).map((u) => object(u.payee).merchant_id),
    ...transactions.flatMap((t) => [object(t.seller).merchant_id, object(t.seller).merchant_account_id]),
  ];
  if (merchants.some((m) => id(m) && m !== account.merchantAccount)) return null;
  const eventType = id(event.event_type) ?? 'other';
  const kind = ['PAYMENT.CAPTURE.REFUNDED', 'PAYMENT.REFUND.PENDING', 'PAYMENT.REFUND.FAILED'].includes(eventType)
    ? 'refund'
    : eventType === 'PAYMENT.CAPTURE.REVERSED'
      ? 'reversal'
      : ['CUSTOMER.DISPUTE.CREATED', 'CUSTOMER.DISPUTE.UPDATED', 'CUSTOMER.DISPUTE.RESOLVED'].includes(eventType)
        ? 'dispute'
        : 'other';
  const related = object(object(r.supplementary_data).related_ids);
  const up = list(r.links).find((l) => l.rel === 'up')?.href;
  const linked = typeof up === 'string' ? up.match(/\/captures\/([a-zA-Z0-9_-]+)(?:[?#/]|$)/)?.[1] : undefined;
  const captureIds = transactions.map((t) => id(t.seller_transaction_id)).filter((v): v is string => !!v);
  const captureId = id(related.capture_id) ?? id(r.capture_id) ?? linked ?? (kind === 'reversal' ? id(r.id) : captureIds[0]);
  const orderId = id(related.order_id) ?? id(r.order_id) ?? (eventType.startsWith('CHECKOUT.ORDER.') ? id(r.id) : undefined);
  const refundId = id(r.refund_id) ?? (kind === 'refund' ? id(r.id) : undefined);
  const disputeId = id(r.dispute_id);
  const time = typeof event.create_time === 'string' ? Date.parse(event.create_time) : NaN;
  const key = id(event.id) ?? 'body:' + createHash('sha256').update(raw).digest('hex');
  return {
    account,
    source: 'webhook',
    id: 'paypal:' + account.merchantAccount + ':' + key,
    eventType,
    kind,
    ...(captureId && { captureId }),
    ...(captureIds.some((c) => c !== captureId) && { captureIds }),
    ...(orderId && { orderId }),
    ...(refundId && { refundId }),
    ...(disputeId && { disputeId }),
    ...(Number.isFinite(time) && { providerTimeMs: time }),
    ...readPaypalMoney((r.amount ?? r.dispute_amount) as PaypalMoney),
  };
}

/** HTTP status to return verbatim. Only an approval can initiate a capture. */
export async function webhook(
  client: PaypalProvider,
  account: ProviderAccount,
  runtime: PaypalRuntime,
  params: CoreWebhookParams
) {
  const raw = params.rawBody;
  if (typeof raw !== 'string' || !(await client.verifyWebhookSignature({ ...params, rawBody: raw }))) return 401;
  try {
    const event = map(raw, account);
    if (!event) return 403;
    if (event.eventType === 'CHECKOUT.ORDER.APPROVED' && event.orderId) {
      const unit = list(object(JSON.parse(raw).resource).purchase_units)[0];
      if (
        unit?.custom_id &&
        unit.custom_id === unit.reference_id &&
        (await runtime.approveReference(unit.custom_id, account, event.orderId))
      )
        return 200;
    }
    const sales = ['PAYMENT.CAPTURE.COMPLETED', 'PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.DECLINED', 'PAYMENT.CAPTURE.PENDING'];
    if (sales.includes(event.eventType) && event.orderId) {
      const reference = object(JSON.parse(raw).resource).custom_id;
      if (reference && (await runtime.observeReference(reference, account, event.orderId))) return 200;
    }
    return (await runtime.ingestProviderEvent(event)) ? 200 : 503;
  } catch {
    return 503;
  }
}
