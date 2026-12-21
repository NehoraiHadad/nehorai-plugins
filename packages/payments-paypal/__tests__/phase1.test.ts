import { afterEach, expect, it, vi } from 'vitest';
import { amount, setup } from './core-fixture.js';
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each([
  ['PAYMENT.CAPTURE.REFUNDED', 'refund'],
  ['PAYMENT.REFUND.PENDING', 'refund'],
  ['PAYMENT.REFUND.FAILED', 'refund'],
  ['PAYMENT.CAPTURE.REVERSED', 'reversal'],
  ...['CREATED', 'UPDATED', 'RESOLVED'].map((s) => ['CUSTOMER.DISPUTE.' + s, 'dispute']),
  ['SOMETHING.NEW', 'other'],
])('only records and alerts once for %s', async (type, kind) => {
  const f = setup();
  const resource = {
    id: 'R',
    amount,
    dispute_id: 'D',
    supplementary_data: { related_ids: { order_id: 'O', capture_id: 'C' } },
    email: 'secret',
  };
  const commit = vi.spyOn(f.storage, 'commit');
  for (let i = 0; i < 2; i++) expect(await f.hook(type, resource)).toBe(200);
  const stored = commit.mock.calls.filter(([writes]) => writes.some((w) => w.type === 'providerEvent'));
  expect(stored).toHaveLength(1);
  expect(stored[0][0]).toEqual([
    expect.objectContaining({ type: 'providerEvent', id: 'paypal:shop:E', kind, eventType: type, orderId: 'O' }),
    expect.objectContaining({ task: expect.objectContaining({ kind: 'alert' }) }),
  ]);
  // The first delivery sent the owner alert before answering. The redelivery sends nothing.
  expect(f.alert).toHaveBeenCalledOnce();
  expect(f.alert).toHaveBeenCalledWith(expect.objectContaining({ reason: 'provider_event', detail: 'paypal:shop:E' }));
  expect(JSON.stringify(commit.mock.calls)).not.toContain('secret');
  expect(f.calls.every((c) => c.path.endsWith('verify-webhook-signature'))).toBe(true);
});
it('rejects unverifiable events and another merchant', async () => {
  const f = setup();
  expect(await f.hook('PAYMENT.CAPTURE.REVERSED', { payee: { merchant_id: 'other' } })).toBeGreaterThanOrEqual(400);
  f.state.signature = 'FAILURE';
  expect(await f.raw('{}')).toBeGreaterThanOrEqual(400);
  expect(await f.runtime.listUnhandled()).toEqual([]);
});
it('keys verified unknown and malformed events by exact body', async () => {
  const f = setup();
  for (const raw of ['{', '{  }', '{"id":99}']) for (let i = 0; i < 2; i++) expect(await f.raw(raw)).toBe(200);
  expect(await f.runtime.listUnhandled()).toHaveLength(3);
  expect(f.alert).toHaveBeenCalledTimes(3);
  expect(await f.storage.dueEffects(f.clock.ms, 20)).toEqual([]);
});
it.each([false, true])('checks storage after ambiguous commit, committed=%s', async (committed) => {
  const f = setup();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    if (committed) await commit(writes);
    return false;
  };
  expect(await f.raw('{}')).toBe(committed ? 200 : 503);
  f.storage.commit = async () => {
    throw Error('offline');
  };
  expect(await f.raw('{"id":"2"}')).toBe(503);
});
it.each(['PENDING', 'PARTIALLY_REFUNDED', 'REFUNDED', 'COMPLETED'])('maps %s without dropping evidence', async (status) => {
  const f = setup();
  await f.open();
  f.state.captures = [{ id: 'C', status, amount }];
  if (status === 'COMPLETED') f.state.refunds = [{ id: 'R', status: 'PENDING', amount }];
  const c = (await f.storage.get('checkout', 'pack.1'))!;
  const read = await (await f.paypal.observe([c]))(c);
  expect(read).toMatchObject({ status: 'read', complete: true, payments: [{ shown: 'unsure' }] });
  expect(!!read.evidence).toBe(status !== 'PENDING');
  await f.approve();
  expect(f.fulfil).not.toHaveBeenCalled();
});
it('stores evidence from unreadable orders with no capture', async () => {
  const f = setup();
  await f.open();
  f.state.refunds = [{ status: 'FAILED' }];
  f.unit.custom_id = 'wrong';
  await f.approve();
  expect(await f.storage.eventsForOrder(f.paypal.account, 'O')).toHaveLength(1);
});
it('reads after lost POST, never re-sends or calls refund', async () => {
  const f = setup();
  await f.open();
  f.state.lostCapture = true;
  await Promise.all([f.approve(), f.approve()]);
  expect(f.calls.filter((c) => c.path.endsWith('/capture'))).toHaveLength(1);
  expect(f.calls.some((c) => c.path.includes('refund'))).toBe(false);
  expect(f.fulfil).toHaveBeenCalledOnce();
});

it('preserves the raw verification body and identifies a refund from the up link', async () => {
  const f = setup();
  const body =
    '{"event_type": "PAYMENT.REFUND.PENDING", "resource":{"id":"R","links":[{"rel":"up","href":"https://api.paypal.com/v2/payments/captures/C"}],"amount":{"value":"1.00","currency_code":"ILS"}}}';
  expect(await f.raw(body)).toBe(200);
  expect(f.calls[0].body).toContain('"webhook_event":' + body);
  expect(await f.storage.eventsForOrder(f.paypal.account, 'unknown', 'C')).toMatchObject([
    { captureId: 'C', refundId: 'R', amountMinor: 100, currency: 'ILS' },
  ]);
});
it('indexes all seller transactions and tolerates malformed money', async () => {
  const f = setup();
  expect(
    await f.hook('CUSTOMER.DISPUTE.UPDATED', {
      dispute_id: 'D',
      dispute_amount: { currency_code: ['ILS'], value: '1.00' },
      disputed_transactions: [{ seller_transaction_id: 'C' }, { seller_transaction_id: 'C2' }],
    })
  ).toBe(200);
  for (const capture of ['C', 'C2'])
    expect(await f.storage.eventsForOrder(f.paypal.account, 'O', capture)).toMatchObject([{ disputeId: 'D' }]);
});
it('refuses fresh and subsequent clean confirmations after a pending refund on a completed capture', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  f.state.refunds = [{ id: 'R', amount, status: 'PENDING' }];
  expect(await f.runtime.confirmCapture('paypal:shop:C')).toBe(false);
  f.state.refunds = [];
  expect(await f.runtime.confirmCapture('paypal:shop:C')).toBe(false);
  expect(await f.runtime.listUnhandled()).toMatchObject([{ refundId: 'R', orderId: 'O', captureId: 'C' }]);
  expect(f.alert.mock.calls.filter(([a]) => a.reason === 'provider_event')).toHaveLength(1);
});
it('checks account, order and reference before capture', async () => {
  const f = setup();
  await f.open();
  expect(await f.runtime.approveReference('sc:pack.1', f.paypal.account, 'OTHER')).toBeNull();
  expect(await f.runtime.approveReference('sc:pack.1', { ...f.paypal.account, merchantAccount: 'elsewhere' }, 'O')).toBeNull();
  f.unit.reference_id = 'wrong';
  await f.approve();
  expect(f.calls.some((c) => c.path.endsWith('/capture'))).toBe(false);
});

it('routes sale notifications by order, and only approval can send a capture', async () => {
  const f = setup();
  await f.open();
  const resource = { custom_id: 'sc:pack.1', supplementary_data: { related_ids: { order_id: 'O' } } };
  expect(await f.hook('PAYMENT.CAPTURE.PENDING', resource)).toBe(200);
  expect(f.calls.some(c => c.path.endsWith('/capture'))).toBe(false);
  expect(await f.hook('CHECKOUT.ORDER.APPROVED')).toBe(200);
  expect(await f.hook('PAYMENT.CAPTURE.COMPLETED', resource)).toBe(200);
  expect(f.fulfil).toHaveBeenCalledOnce();
  expect(await f.runtime.listUnhandled()).toEqual([]);
});

it.each([400, 401, 403, 408, 409, 422, 429, 500, 503, 200, 0])(
  'classifies capture HTTP %i conservatively',
  async (status) => {
    const f = setup();
    await f.open();
    const real = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/capture')) return real(url, init);
      if (!status) throw Error('offline');
      return Response.json(
        status === 200
          ? { status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ status: 'COMPLETED' }] } }] }
          : { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'INSTRUMENT_DECLINED' }] },
        { status }
      );
    });
    await f.approve();
    const attempt = await f.storage.get('attempt', 'capture:pack.1');
    expect(attempt).toMatchObject(
      [400, 401, 403, 422].includes(status) ? { state: 'failed', cause: 'provider' } : { state: 'unknown' }
    );
    expect(f.calls.filter((c) => c.path.endsWith('/orders/O'))).toHaveLength(2);
  }
);
it('retains an unlinked reversal without treating the resource id as a capture', async () => {
  const f = setup();
  expect(await f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'REV' })).toBe(200);
  const [event] = await f.runtime.listUnhandled();
  expect(event.kind).toBe('reversal');
  expect(event.captureId).toBeUndefined();
});
it('starts the capture timeout after OAuth and exposes the HTTP status', async () => {
  const { PaypalProvider } = await import('../src/index.js');
  const client = new PaypalProvider({ clientId: 'id', clientSecret: 'secret', environment: 'sandbox' });
  const calls: string[] = [];
  const timer = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    calls.push('timer');
    return new AbortController().signal;
  });
  try {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/token')) {
        calls.push('token');
        return Response.json({ access_token: 'test', expires_in: 3600 });
      }
      calls.push('post');
      return Response.json({ name: 'UNPROCESSABLE_ENTITY' }, { status: 422 });
    });
    const result = await client.capture({ providerIntentId: 'O', authorizationCode: 'O', idempotencyKey: 'capture' });
    expect.soft(calls).toEqual(['token', 'timer', 'post']);
    expect(result).toMatchObject({ httpStatus: 422 });
  } finally {
    timer.mockRestore();
  }
});
