import { paymentKey, type createPayments, type ProviderAccount, type RefundRequest, type RefundResult } from '@nehorai/payments/core';
import type { PaypalProvider } from './paypal-provider.js';

export type PaypalRuntime = Pick<ReturnType<typeof createPayments>, 'refunds' | 'approveReference' | 'settleReference'>;

export function refundTime(createdAt: string | undefined, observedAtMs: number) {
  const created = Date.parse(createdAt ?? '');
  return Number.isFinite(created) && created <= observedAtMs
    ? { effectiveAtMs: created } : { effectiveAtMs: observedAtMs, timeUnknown: true };
}

export async function refundCapture(
  client: PaypalProvider, account: ProviderAccount, { refunds }: PaypalRuntime, request: RefundRequest,
  key: (operation: string, id: string) => string, now: () => number
): Promise<RefundResult> {
  const prefix = paymentKey(account, '');
  const capture = request.paymentKey.slice(prefix.length);
  if (!request.paymentKey.startsWith(prefix) || !/^[A-Za-z0-9_-]+$/.test(capture)) return { ok: false, reason: 'refused' };
  const requested = await refunds.requestRefund(request);
  if (!requested.ok || requested.reversal.state !== 'requested') return requested;
  const { id, amountMinor, currency } = requested.reversal;
  const claim = await refunds.claimRefund(id, 'paypal');
  if (!claim.ok) return claim;
  const result = await client.refund({
    providerTransactionId: capture, amount: { amountMinor, currency }, idempotencyKey: key('refund', id),
  });
  const reference = result.providerRefundId;
  if (!reference || !result.status || result.refundedAmount?.currency !== currency ||
      result.refundedAmount.amountMinor !== amountMinor) return refunds.markUnknown(id, reference);
  if (result.status === 'pending') return refunds.markUnknown(id, reference, 'pending');
  return refunds.recordProof(id, result.status === 'succeeded' ? 'proven' : 'failed', {
    by: 'paypal', reference, evidence: 'paypal:refund:' + reference, ...refundTime(result.createdAt, now()), amountMinor, currency,
  }, 'provider');
}
