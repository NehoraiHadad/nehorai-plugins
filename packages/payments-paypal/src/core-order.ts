import { createHash } from 'node:crypto';
import type { Checkout, CheckoutObservation, ProviderAccount, ReturnEvidence, Shown } from '@nehorai/payments/core';
import type { PaypalProvider } from './paypal-provider.js';
import { readPaypalMoney, type PaypalOrder } from './paypal-types.js';

/** A one-time order page of this account. A subscription's first page is an agreement and never comes here. */
export function owns(account: ProviderAccount, checkout: Checkout) {
  return (
    checkout.account.provider === account.provider &&
    checkout.account.merchantAccount === account.merchantAccount &&
    checkout.order.kind !== 'subscription_first'
  );
}

// Hash only return evidence, so a changing approval link or payer never creates a new alert.
function extract(order?: PaypalOrder): ReturnEvidence | undefined {
  if (!Array.isArray(order?.purchase_units)) return;
  const rows = order.purchase_units.flatMap((unit) => {
    const payments = unit?.payments;
    const captures = Array.isArray(payments?.captures) ? payments.captures : [];
    const refunds = Array.isArray(payments?.refunds) ? payments.refunds : [];
    return [
      ...refunds.map((r) => ['refund', r?.id, r?.status, r?.amount?.value, r?.amount?.currency_code]),
      ...captures
        .filter((c) => c?.status === 'REFUNDED' || c?.status === 'PARTIALLY_REFUNDED')
        .map((c) => ['capture', c.id, c.status, c.amount?.value, c.amount?.currency_code]),
    ];
  });
  if (!rows.length) return;
  const digest = createHash('sha256')
    .update(JSON.stringify(rows.map((row) => JSON.stringify(row)).sort()))
    .digest('hex');
  const payments = order.purchase_units[0]?.payments;
  const captureId = payments?.captures?.length === 1 ? payments.captures[0]?.id : undefined;
  const refund = payments?.refunds?.length === 1 ? payments.refunds[0] : undefined;
  return {
    digest,
    ...(typeof captureId === 'string' && { captureId }),
    ...(typeof refund?.id === 'string' && { refundId: refund.id }),
    ...readPaypalMoney(refund?.amount),
  };
}

export async function readOrder(client: PaypalProvider, account: ProviderAccount, checkout: Checkout) {
  const id = checkout.page.providerOrderId;
  if (!owns(account, checkout) || !id) return { order: null };
  const { order } = await client.getPayment(id);
  const evidence = extract(order);
  const bad = { order: null, evidence };
  if (
    !order ||
    order.id !== id ||
    order.intent !== 'CAPTURE' ||
    !Array.isArray(order.purchase_units) ||
    order.purchase_units.length !== 1
  )
    return bad;
  const unit = order.purchase_units[0];
  const total = readPaypalMoney(unit?.amount);
  const payee = unit?.payee as { merchant_id?: string } | undefined;
  if (
    !unit ||
    (payee?.merchant_id && payee.merchant_id !== account.merchantAccount) ||
    unit.custom_id !== checkout.reference ||
    unit.reference_id !== checkout.reference ||
    total?.amountMinor !== checkout.order.amountMinor ||
    total.currency !== checkout.order.currency
  )
    return bad;
  const captures = unit.payments?.captures ?? [];
  if (
    !Array.isArray(captures) ||
    !Array.isArray(unit.payments?.refunds ?? []) ||
    (!captures.length &&
      !['CREATED', 'SAVED', 'APPROVED', 'PAYER_ACTION_REQUIRED', 'VOIDED', 'COMPLETED'].includes(order.status ?? ''))
  )
    return bad;
  return { order: { status: order.status, captures }, evidence };
}

export async function observeOrder(
  client: PaypalProvider,
  account: ProviderAccount,
  checkout: Checkout,
  readAtMs: number
): Promise<CheckoutObservation> {
  const { order, evidence } = await readOrder(client, account, checkout);
  const unreadable = { status: 'unreadable', readAtMs, evidence } as const;
  if (!order) return unreadable;
  const payments: Extract<CheckoutObservation, { status: 'read' }>['payments'] = [];
  for (const capture of order.captures) {
    const amount = readPaypalMoney(capture?.amount);
    if (
      !amount ||
      typeof capture.id !== 'string' ||
      !capture.id ||
      (capture.custom_id !== undefined && capture.custom_id !== checkout.reference)
    )
      return unreadable;
    const payment = {
      ...amount,
      paymentId: capture.id,
      date: capture.create_time ?? null,
      customerId: null,
      paymentMethodId: null,
      documentId: null,
    };
    const shown: Shown = evidence
      ? 'unsure'
      : capture.status === 'COMPLETED'
        ? 'succeeded'
        : capture.status === 'DECLINED' || capture.status === 'FAILED'
          ? 'declined'
          : 'unsure';
    payments.push({ payment, shown });
  }
  return { status: 'read', complete: true, readAtMs, payments, evidence };
}
