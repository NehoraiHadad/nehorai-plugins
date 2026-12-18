import { expect, it, vi } from 'vitest';
import { canResume, orderAnswer } from '../src/core/index.js';
import { DAY, HOUR } from '../src/core/periods.js';
import { providerError, providerOk } from '../src/types/provider-result.js';
import { proof } from './runtime-fixture.js';
import { setup } from './subscription-runtime-fixture.js';
import { feb, policy, row } from './subscriptions-fixture.js';

async function stopped(confirmed = true) {
  const f = setup();
  await f.start();
  f.clock.ms += HOUR;
  const sub = async () => (await f.subscriber()).subscriptions[0];
  const cancel = (by: 'user' | 'admin' = 'user') => f.runtime.requestCancel('buyer', 1, by, 'stop');
  const resume = () => f.runtime.requestResume('buyer', 1);
  await cancel();
  if (confirmed) {
    await f.sweep();
    await f.sweep();
    expect((await sub()).order?.state).toBe('ended');
  }
  return { ...f, sub, cancel, resume };
}

it.each([false, true])('resumes on the current card with cancellation already confirmed = %s', async confirmed => {
  const f = await stopped(confirmed);
  f.subscriptions.salesEnabled = false;
  const read = vi.spyOn(f.provider, 'activePaymentMethod');
  const create = vi.spyOn(f.provider, 'createOrder');
  expect(await f.sub()).not.toHaveProperty('pastOrders');
  expect(await f.resume()).toBe(true);
  expect(await f.resume()).toBe(false);
  expect(await f.sub()).toMatchObject({ stop: { by: 'user' }, entitledUntilMs: feb });
  if (!confirmed) {
    await f.sweep();
    expect(f.calls.at(-1)).toBe('cancel:r');
    const list = vi.spyOn(f.provider, 'listOrders').mockResolvedValueOnce(providerError('unavailable', 'lost'));
    await f.sweep();
    expect(list).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    f.clock.ms += 300_000;
  }
  await f.sweep();
  await f.sweep();
  expect(read).toHaveBeenCalledExactlyOnceWith('c');
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][0]).toMatchObject({ reference: 'app:sub:buyer.1-r1', paymentMethodId: 'current', dateStart: '2026-02-15' });
  expect(await f.sub()).toMatchObject({ stop: null, resume: null, entitledUntilMs: feb + 3 * DAY, periods: [{ index: 0 }] });
  expect(f.alerts).not.toContain('order_unexpected');
  await f.cancel();
  await f.resume();
  f.clock.ms += HOUR;
  await f.sweep();
  await f.sweep();
  expect(f.calls.slice(-2)).toEqual(['cancel:r1', 'app:sub:buyer.1-r2']);
});

it('waits through the quiet window and read failures, then fails once on a missing card', async () => {
  const f = setup();
  await f.start();
  await f.runtime.requestCancel('buyer', 1, 'user', 'stop');
  await f.runtime.requestResume('buyer', 1);
  const read = vi
    .spyOn(f.provider, 'activePaymentMethod')
    .mockResolvedValueOnce(providerError('unavailable', 'lost'))
    .mockResolvedValueOnce(providerOk(null));
  await f.sweep();
  await f.sweep();
  expect(read).not.toHaveBeenCalled();
  f.clock.ms += 300_000;
  await f.sweep();
  expect((await f.subscriber()).subscriptions[0].resume).toBeTruthy();
  expect((await f.subscriber()).nextCheckAtMs).toBe(f.clock.ms + 300_000);
  f.clock.ms += 300_000;
  await f.sweep();
  await f.sweep();
  expect((await f.subscriber()).subscriptions[0]).toMatchObject({ stop: { by: 'user' }, resume: null });
  expect(f.alerts.filter(a => a === 'order_failed')).toHaveLength(1);
});

it.each(['user', 'admin', 'refund', 'erase'] as const)('withdraws a pending resume on %s', async action => {
  const f = await stopped();
  await f.resume();
  if (action === 'refund') await f.runtime.refunds.recordExternalRefund('sim:test:1', { ...proof(), effectiveAtMs: f.clock.ms });
  else if (action === 'erase') await f.runtime.requestErasure('buyer');
  else expect(await f.cancel(action)).toBe(true);
  await f.sweep();
  expect((await f.sub()).resume).toBeNull();
  expect(f.calls.at(-1)).toBe('cancel:r');
  if (action === 'admin') expect((await f.sub()).stop?.by).toBe('admin');
  expect(await f.resume()).toBe(action === 'user');
});

it('closes requests an hour early and alerts if a pending resume expires', async () => {
  const f = await stopped();
  expect(canResume(await f.subscriber(), await f.sub(), feb - HOUR)).toBe(false);
  await f.resume();
  f.clock.ms = feb;
  await f.sweep();
  expect(await f.sub()).toMatchObject({ resume: null, status: 'ended' });
  expect(f.alerts).toContain('order_failed');
});

it('holds old charges, alerts on reactivation and admits only the replacement renewal', async () => {
  const f = await stopped();
  await f.resume();
  await f.sweep();
  f.items[0].status = 'active';
  f.rows.push(row(), { ...row(feb, '3'), recurringItemIds: ['r1'] });
  f.clock.ms = feb + HOUR;
  await f.sweep();
  expect(f.alerts).toContain('order_unexpected');
  expect(f.alerts).not.toContain('renewal_unattributed');
  expect(await f.storage.get('payment', 'sim:test:2')).toMatchObject({ disposition: { status: 'held' }, subscription: { sequence: 1 } });
  expect((await f.sub()).periods[1].paymentKey).toBe('sim:test:3');
});

it('records a late answer against history without rebinding the new order', async () => {
  const f = await stopped();
  await f.resume();
  await f.sweep();
  const before = await f.subscriber();
  const attempt = (await f.storage.get('attempt', 'app:sub:buyer.1#create1'))!;
  const result = orderAnswer(before, attempt, providerOk({ recurringItemId: 'extra' }), f.clock.ms, policy);
  expect(result.subscriber.subscriptions[0].order).toEqual(before.subscriptions[0].order);
  expect(result.subscriber.orderAlerts).toContain('order_unexpected:extra');
  expect(result.writes.some(w => w.type === 'attempt')).toBe(true);
});

it('refreshes the card for an operator retry after refusal', async () => {
  const f = await stopped();
  const create = vi.spyOn(f.provider, 'createOrder').mockResolvedValueOnce(providerError('invalid_request', 'refused'));
  await f.resume();
  await f.sweep();
  expect((await f.sub()).order?.state).toBe('not_created');
  f.provider.activePaymentMethod = async () => providerOk('latest');
  expect(await f.runtime.retryOrder('buyer', 'app:sub:buyer.1-r1#create1')).toBe(true);
  await f.sweep();
  expect(create.mock.calls[1][0].paymentMethodId).toBe('latest');
  expect((await f.sub()).order?.state).toBe('exists');
});

it('honors a cancellation between planning and sending', async () => {
  const f = await stopped();
  await f.resume();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    const ok = await commit(writes);
    if (ok && writes.some(w => w.type === 'attempt' && w.operation === 'create_order' && w.state === 'sent')) await f.cancel();
    return ok;
  };
  await f.sweep();
  expect(f.calls.at(-1)).toBe('cancel:r');
  expect((await f.sub()).order?.state).toBe('never');
});

it('keeps billing clearance blocked while a past item can bill', async () => {
  const f = await stopped();
  await f.resume();
  await f.sweep();
  f.items[0].status = 'active';
  f.clock.ms += HOUR;
  await f.runtime.requestErasure('buyer');
  await f.sweep();
  await f.sweep();
  expect(f.quiet.size).toBe(0);
  f.items[0].status = 'canceled';
  f.clock.ms += DAY;
  await f.sweep();
  expect(f.quiet.size).toBe(1);
});

it('does not send another cancel when the user withdraws intent during verification', async () => {
  const f = await stopped(false);
  await f.resume();
  await f.sweep();
  await f.cancel();
  f.provider.listOrders = async () => providerError('unavailable', 'offline');
  await f.sweep();
  expect(f.calls).toEqual(['app:sub:buyer.1', 'cancel:r']);
  expect((await f.sub()).resume).toBeNull();
});

it('reads the old order again after the request and cancels it once more when it came back', async () => {
  const f = await stopped();
  f.items[0].status = 'active';
  f.clock.ms += 1000;
  await f.resume();
  await f.sweep();
  expect(f.calls).toEqual(['app:sub:buyer.1', 'cancel:r', 'cancel:r']);
  expect(f.alerts).toContain('order_unexpected');
  expect((await f.subscriber()).orderAlerts).toContain('order_unexpected:r');
  await f.sweep();
  expect(f.items[0].status).toBe('canceled');
  expect((await f.subscriber()).orderAlerts).not.toContain('order_unexpected:r');
  expect(f.calls.at(-1)).toBe('app:sub:buyer.1-r1');
});

it('creates nothing while the old order cannot be read again', async () => {
  const f = await stopped();
  f.clock.ms += 1000;
  await f.resume();
  f.provider.listOrders = async () => providerError('unavailable', 'offline');
  await f.sweep();
  expect(f.calls.at(-1)).toBe('cancel:r');
  expect((await f.subscriber()).nextCheckAtMs).toBe(f.clock.ms + 300_000);
});

it('a request that lost a commit race never takes back a later cancel', async () => {
  const f = await stopped();
  const commit = f.storage.commit.bind(f.storage);
  let raced = false;
  f.storage.commit = async writes => {
    if (raced) return commit(writes);
    raced = true;
    expect(await f.resume()).toBe(true);
    f.clock.ms += 1000;
    expect(await f.cancel()).toBe(true);
    return commit(writes);
  };
  expect(await f.resume()).toBe(false);
  expect(await f.sub()).toMatchObject({ resume: null, stop: { atMs: f.clock.ms - 1000, withdrawnAtMs: f.clock.ms } });
});

it('proves the old order cancelled in the same pass that replaces it', async () => {
  const f = await stopped();
  await f.resume();
  vi.spyOn(f.provider, 'activePaymentMethod').mockResolvedValueOnce(providerError('unavailable', 'lost'));
  await f.sweep();
  f.items[0].status = 'active';
  f.clock.ms += 300_000;
  await f.sweep();
  expect(f.calls.at(-1)).toBe('cancel:r');
  expect(f.calls.filter(c => c === 'cancel:r')).toHaveLength(2);
});

it('does not take an old order missing from the list as cancelled', async () => {
  const f = await stopped();
  f.clock.ms += 2 * DAY;
  await f.resume();
  f.items.length = 0;
  await f.sweep();
  expect(f.calls.at(-1)).toBe('cancel:r');
  expect((await f.sub()).resume).toBeTruthy();
});
