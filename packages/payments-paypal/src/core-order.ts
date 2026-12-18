import type { Checkout, CheckoutObservation, ProviderAccount, ReversalProof, Shown } from '@nehorai/payments/core';
import { refundTime } from './core-refund.js';
import type { PaypalProvider } from './paypal-provider.js';
import { readPaypalMoney } from './paypal-types.js';

export function owns(account: ProviderAccount, checkout: Checkout) {
  return checkout.account.provider === account.provider && checkout.account.merchantAccount === account.merchantAccount &&
    checkout.order.kind === 'credit_pack';
}

export async function readOrder(client: PaypalProvider, account: ProviderAccount, checkout: Checkout) {
  const id = checkout.page.providerOrderId;
  if (!owns(account, checkout) || !id) return null;
  const { order } = await client.getPayment(id);
  if (!order || order.id !== id || (order.intent && order.intent !== 'CAPTURE') || order.purchase_units?.length !== 1) return null;
  const unit = order.purchase_units[0];
  const total = readPaypalMoney(unit?.amount);
  if (!unit || unit.custom_id !== checkout.reference || unit.reference_id !== checkout.reference ||
      total?.amountMinor !== checkout.order.amountMinor || total.currency !== checkout.order.currency) return null;
  const captures = unit.payments?.captures ?? [];
  if (!Array.isArray(captures) || (!captures.length && !['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED', 'VOIDED'].includes(order.status ?? ''))) return null;
  return { status: order.status, captures, refunds: unit.payments?.refunds ?? [] };
}

export async function observeOrder(
  client: PaypalProvider, account: ProviderAccount, checkout: Checkout, readAtMs: number
): Promise<CheckoutObservation> {
  const unreadable = { status: 'unreadable', readAtMs } as const;
  const payments: Extract<CheckoutObservation, { status: 'read' }>['payments'] = [];
  const order = await readOrder(client, account, checkout);
  if (!order) return unreadable;
  const refunds = readRefunds(order.refunds, checkout.order.currency, account.provider, readAtMs);
  const returned = refunds?.reduce((sum, proof) => sum + proof.amountMinor, 0);
  let complete = true;
  for (const capture of order.captures) {
    const amount = readPaypalMoney(capture?.amount);
    if (!amount || typeof capture.id !== 'string' || !capture.id ||
        (capture.custom_id !== undefined && capture.custom_id !== checkout.reference)) return unreadable;
    const payment = {
      ...amount, paymentId: capture.id, date: capture.create_time ?? null,
      customerId: null, paymentMethodId: null, documentId: null,
    };
    const full = capture.status === 'REFUNDED';
    const refunded = full || capture.status === 'PARTIALLY_REFUNDED';
    // Order refunds have no capture association on multi-capture orders.
    if (refunded && (order.captures.length !== 1 || !returned || returned > amount.amountMinor ||
        full !== (returned === amount.amountMinor))) {
      payments.push({ payment, shown: 'unsure', pendingRefund: full ? 'full' : 'partial' });
      complete = false;
      continue;
    }
    if (!refunds || (!refunded && returned)) return unreadable;
    const shown: Shown = refunded || capture.status === 'COMPLETED' ? 'succeeded'
      : capture.status === 'DECLINED' || capture.status === 'FAILED' ? 'declined' : 'unsure';
    payments.push({ shown, refunds, payment });
  }
  return { status: 'read', complete, readAtMs, payments };
}

function readRefunds(rows: unknown, currency: string, by: string, readAtMs: number) {
  if (!Array.isArray(rows)) return null;
  const refunds: ReversalProof[] = [];
  const ids = new Set<string>();
  for (const refund of rows) {
    const value = readPaypalMoney(refund?.amount);
    const id = refund?.id;
    if (!value || value.currency !== currency ||
        typeof id !== 'string' || !id || id !== id.trim() || ids.has(id) || refund.status !== 'COMPLETED') return null;
    ids.add(id);
    refunds.push({ ...value, by, reference: id, evidence: 'paypal:refund:' + id, ...refundTime(refund.create_time, readAtMs) });
  }
  return refunds;
}
