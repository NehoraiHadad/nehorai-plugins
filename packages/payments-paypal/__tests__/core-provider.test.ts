import { afterEach, expect, it, vi } from 'vitest';
import { amount, reference, setup } from './core-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('binds the created order, recovers lost capture and grants once across return, webhook and sweep', async () => {
  const f = setup();
  expect(await f.open()).toEqual({ status: 'redirect', url: 'https://pay' });
  expect(f.calls[0].body).toMatchObject({ intent: 'CAPTURE', purchase_units: [f.unit] });
  expect(f.calls[0].key).toBeTruthy();
  f.state.lostCapture = true;
  f.clock.ms += 600000;
  await Promise.all([f.approve(), f.hook('CHECKOUT.ORDER.APPROVED'), f.runtime.runDue({ deadlineMs: f.clock.ms + 1000, limit: 10 })]);
  await f.hook('CHECKOUT.ORDER.APPROVED');
  expect(f.calls.filter(c => c.path.endsWith('/capture'))).toHaveLength(1);
  expect(f.fulfil).toHaveBeenCalledOnce();
  expect(await f.storage.get('payment', 'paypal:shop:C')).toMatchObject({ succeeded: true });
});

it.each([{ custom_id: 'foreign' }, { reference_id: 'other' },
  { amount: { ...amount, value: '6.00' } }, { amount: { ...amount, currency_code: 'USD' } }])('rejects %j', async patch => {
  const f = setup();
  await f.open();
  Object.assign(f.unit, patch);
  await f.approve();
  expect(f.calls.some(c => c.path.endsWith('/capture'))).toBe(false);
});

it('ignores unsigned approvals, wrong accounts, expired approvals and premature capture notifications', async () => {
  const f = setup();
  await f.open();
  await f.hook('PAYMENT.CAPTURE.COMPLETED', { id: 'C', custom_id: reference, amount });
  f.state.signature = 'FAILURE';
  expect(await f.hook('CHECKOUT.ORDER.APPROVED')).toBe('unverified');
  await f.runtime.approveReference(reference, { provider: 'paypal', merchantAccount: 'other' }, 'O');
  f.clock.ms += 3600000;
  await f.approve();
  expect(f.calls.some(c => c.path.endsWith('/capture'))).toBe(false);
  expect(f.fulfil).not.toHaveBeenCalled();
});

it('keeps a lost create unknown and never captures an unbound order', async () => {
  const f = setup();
  f.state.lostCreate = true;
  await f.open();
  await f.hook('CHECKOUT.ORDER.APPROVED');
  expect(await f.storage.get('attempt', 'open_page:pack.1')).toMatchObject({ state: 'unknown' });
  expect(f.calls.some(c => c.path.endsWith('/capture'))).toBe(false);
});

it.each([200, 500])('proves a %i refund only once', async n => {
  const f = setup();
  await f.open();
  await f.approve();
  await f.refund(n);
  await f.refund(n);
  const requests = f.calls.filter(c => c.path.endsWith('/captures/C/refund'));
  expect(requests).toHaveLength(1);
  expect(requests[0].key).toBeTruthy();
  expect(await f.storage.get('payment', 'paypal:shop:C')).toMatchObject({ refundedMinor: n, reservedMinor: 0 });
  expect(await f.storage.get('reversal', 'paypal:shop:refund:req')).toMatchObject({ state: 'proven', providerRefundId: 'R', providerRefundStatus: 'succeeded', proof: { reference: 'R' } });
});

it('reconciles pending refunds against the original reservation', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  f.state.refundStatus = 'PENDING';
  await f.refund(500);
  const id = 'paypal:shop:refund:req';
  expect(await f.storage.get('reversal', id)).toMatchObject({ providerRefundId: 'R', providerRefundStatus: 'pending', state: 'unknown' });
  const resource = { id: 'R', status: 'COMPLETED', amount, links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/C' }] };
  await f.hook('PAYMENT.CAPTURE.REFUNDED', resource);
  await f.hook('PAYMENT.CAPTURE.REFUNDED', resource);
  expect(await f.storage.get('reversal', id)).toMatchObject({ state: 'proven', providerRefundStatus: 'succeeded' });
  expect(await f.storage.get('payment', 'paypal:shop:C')).toMatchObject({ refundedMinor: 500, reservedMinor: 0 });
});

it('keeps an unrecognized refund status reserved', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  f.state.refundStatus = 'UNKNOWN';
  await f.refund(200);
  expect(await f.storage.get('payment', 'paypal:shop:C')).toMatchObject({ reservedMinor: 200 });
});

it('observes without capturing and preserves uncertain evidence', async () => {
  const f = setup();
  await f.open();
  const checkout = (await f.storage.latestCheckout('pack'))!;
  const judge = await f.paypal.observe([checkout]);
  expect(await judge(checkout)).toMatchObject({ status: 'read', payments: [] });
  for (const [status, shown] of [['PENDING', 'unsure'], ['DECLINED', 'declined'], ['COMPLETED', 'succeeded']]) {
    f.state.captures = [{ id: 'C', status, amount }];
    expect(await judge(checkout)).toMatchObject({ payments: [{ shown, payment: { paymentId: 'C' } }] });
  }
  f.state.readFailure = true;
  expect(await judge(checkout)).toMatchObject({ status: 'unreadable' });
  expect(f.calls.some(c => c.path.endsWith('/capture'))).toBe(false);
});

it('records external refunds, disputes and reversals against the capture', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  const part = { ...amount, value: '1.00' };
  const external = { id: 'R2', amount: part, status: 'COMPLETED',
    links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/C' }] };
  await f.hook('PAYMENT.CAPTURE.REFUNDED', external);
  await f.hook('PAYMENT.CAPTURE.REFUNDED', external);
  const dispute = { dispute_id: 'D', dispute_amount: part, disputed_transactions: [{ seller_transaction_id: 'C' }] };
  await f.hook('CUSTOMER.DISPUTE.CREATED', dispute);
  const fact = () => f.storage.get('payment', 'paypal:shop:C');
  expect(await fact()).toMatchObject({ disputedMinor: 100, refundedMinor: 100 });
  await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' } });
  await f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'C', amount: part });
  expect(await fact()).toMatchObject({ disputedMinor: 0, chargedBackMinor: 100 });
});

it('locates a signed approval by order id when the event omits units', async () => {
  const f = setup();
  await f.open();
  expect(await f.hook('CHECKOUT.ORDER.APPROVED', { id: 'O' })).toBe('handled');
  expect(f.fulfil).toHaveBeenCalledOnce();
});

it('retries an approval if the first GET failed even when the next read succeeds', async () => {
  const f = setup();
  await f.open();
  const fetch = globalThis.fetch;
  let failed = false;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (!failed && url.endsWith('/orders/O')) {
      failed = true;
      throw Error('offline');
    }
    return fetch(url, init);
  });
  expect(await f.hook('CHECKOUT.ORDER.APPROVED')).toBe('retry');
  await f.hook('CHECKOUT.ORDER.APPROVED');
  expect(f.fulfil).toHaveBeenCalledOnce();
});

it('only accepts credit packs and creates stable account-scoped order keys', async () => {
  const f = setup();
  await f.open();
  const checkout = (await f.storage.latestCheckout('pack'))!;
  const page = { returnUrl: 'https://shop/return', cancelUrl: 'https://shop/cancel' };
  await f.paypal.openPage(checkout, page);
  expect(f.calls[1].key).toBe(f.calls[0].key);
  const foreign = { ...checkout, account: { ...checkout.account, merchantAccount: 'foreign' } };
  const subscription = { ...checkout, order: { ...checkout.order, kind: 'subscription_first' } };
  for (const invalid of [foreign, subscription]) {
    expect(await f.paypal.openPage(invalid, page)).toMatchObject({ ok: false });
    expect(await f.paypal.prepareCapture!(invalid)).toBeNull();
  }
  expect(f.calls).toHaveLength(2);
});
