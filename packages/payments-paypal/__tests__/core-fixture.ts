import { vi } from 'vitest';
import { createPayments, InMemoryPaymentsStorage, paymentKey } from '@nehorai/payments/core';
import { createPaypalCheckoutProvider, PaypalProvider } from '../src/index.js';

export const reference = 'sc:pack.1';
export const amount = { currency_code: 'ILS', value: '5.00' };
const page = { returnUrl: 'https://shop/return', cancelUrl: 'https://shop/cancel' };
const order = { id: 'pack', subjectId: 'buyer', kind: 'credit_pack', amountMinor: 500,
  currency: 'ILS', latePayment: 'grant' as const, details: { credits: 10 } };

export function setup() {
  const clock = { ms: Date.now() };
  const now = () => clock.ms;
  const client = new PaypalProvider({ clientId: 'id', clientSecret: 'secret', environment: 'sandbox', webhookId: 'WH' });
  const paypal = createPaypalCheckoutProvider(client, { merchantAccount: 'shop', now });
  const account = paypal.account;
  const storage = new InMemoryPaymentsStorage();
  const fulfil = vi.fn(async () => {});
  const runtime = createPayments({ app: 'sc', provider: paypal, storage, now,
    handlers: { fulfil, async alert() {} }, refunds: { async reversed() {} } });
  const unit = { custom_id: reference, reference_id: reference, amount: { ...amount } };
  const state = { refunds: [] as object[], captures: [] as object[], signature: 'SUCCESS', captureStatus: 'COMPLETED', lostCreate: false, lostCapture: false,
    readFailure: false, refundStatus: 'COMPLETED', minimalRefund: false, refundDetail: undefined as object | undefined };
  const calls: Array<{ path: string; key: string; body: unknown; prefer?: string }> = [];
  const remote = () => ({ id: 'O', status: state.captures.length ? 'COMPLETED' : 'APPROVED',
    intent: 'CAPTURE', purchase_units: [{ ...unit, payments: { captures: state.captures, refunds: state.refunds } }] });
  vi.stubGlobal('fetch', async (url: string, init: { body?: string; headers: Record<string, string> }) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/token')) return Response.json({ access_token: 'token', expires_in: 3600 });
    const body = init.body ? JSON.parse(init.body) : undefined;
    const prefer = init.headers.Prefer;
    calls.push({ path, prefer, key: init.headers['PayPal-Request-Id'], body });
    if (path.endsWith('/verify-webhook-signature')) return Response.json({ verification_status: state.signature });
    if (path.endsWith('/orders')) {
      if (state.lostCreate) throw Error('lost');
      return Response.json({ id: 'O', links: [{ rel: 'approve', href: 'https://pay' }] });
    }
    if (path.endsWith('/capture')) {
      state.captures = [{ id: 'C', status: state.captureStatus, amount }];
      if (state.lostCapture) throw Error('lost');
    }
    if (path.endsWith('/refund')) {
      const full = prefer === 'return=representation' && !state.minimalRefund;
      return Response.json({ id: 'R', status: state.refundStatus, amount: full ? body.amount : undefined });
    }
    if (path === '/v2/payments/refunds/R') {
      if (!state.refundDetail) throw Error('offline');
      return Response.json(state.refundDetail);
    }
    if (state.readFailure) throw Error('lost');
    return Response.json(remote());
  });
  const open = () => runtime.startCheckout({ account, page, order, validForMs: 3600000 });
  const approve = () => runtime.approveReference(reference, account, 'O');
  const hook = (event_type: string, resource: object = remote()) => paypal.handleWebhook(runtime, {
    authAlgo: 'algo', certUrl: 'url', transmissionId: 'id', transmissionSig: 'sig', transmissionTime: 'time',
    rawBody: JSON.stringify({ event_type, resource, id: 'E', create_time: new Date(now()).toISOString() }),
  });
  const refund = (amountMinor: number) => paypal.refund(runtime, { paymentKey: paymentKey(account, 'C'),
    requestId: 'req', amountMinor, currency: 'ILS', by: 'owner', reason: 'return' });
  return { open, approve, hook, refund, runtime, state, storage, calls, clock, fulfil, unit, paypal };
}
