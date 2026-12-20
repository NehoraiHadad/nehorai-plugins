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
  expect(commit).toHaveBeenCalledTimes(1);
  expect(commit.mock.calls[0][0]).toEqual([
    expect.objectContaining({ type: 'providerEvent', id: 'paypal:shop:E', kind, eventType: type, orderId: 'O' }),
    expect.objectContaining({ task: expect.objectContaining({ kind: 'alert' }) }),
  ]);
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
  expect(await f.storage.dueEffects(f.clock.ms, 20)).toHaveLength(3);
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
