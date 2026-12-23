import { describe, it, expect } from 'vitest';
import type { PaymentsRecord, RenewalRow } from '../src/core/index.js';
import { DAY, HOUR, periodEnd } from '../src/core/periods.js';
import { providerOk, providerError } from '../src/types/provider-result.js';
import { now, feb, item, row, policy } from './subscriptions-fixture.js';
import { setup } from './subscription-runtime-fixture.js';

it('holds erasure through an incomplete order list until a recorded decision', async () => {
  const f = setup();
  await f.start();
  f.items[0].description = 'changed';
  f.clock.ms += DAY;
  await f.runtime.requestErasure('buyer');
  await f.sweep();
  f.provider.listOrders = async () => providerError('unavailable', 'incomplete');
  f.clock.ms += DAY;
  await f.sweep();
  expect(f.calls).toEqual([item.description]);
  expect(f.quiet.size).toBe(0);
  const decision = { by: 'operator', note: 'verified closure at SUMIT' };
  expect(await f.runtime.resolveOrder('buyer', 1, ['other'], decision)).toBe(false);
  expect(await f.runtime.resolveOrder('buyer', 1, ['r'], decision)).toBe(true);
  expect((await f.subscriber()).subscriptions[0].order?.resolution).toEqual({ ...decision, ids: ['r'], atMs: f.clock.ms });
  await f.sweep();
  expect(f.quiet.size).toBe(1);
});

it.each([500, 1001])('checkpoints only after all %i renewals survive a commit conflict', async (count) => {
  const f = setup();
  await f.start();
  f.clock.ms = feb;
  for (let i = 0; i < count; i++) f.rows.push(row(feb, String(i + 2)));
  const commit = f.storage.commit.bind(f.storage);
  const sizes: number[] = [];
  let conflict = true;
  f.storage.commit = async (writes) => {
    if (writes.some(w => w.type === 'pending' || w.type === 'scan')) {
      sizes.push(writes.length);
      if (writes.length > 500) throw new Error('transaction too large');
      if (conflict && sizes.length === 2) return false;
    }
    return commit(writes);
  };
  const duePending = f.storage.duePending.bind(f.storage);
  f.storage.duePending = async () => [];
  await f.sweep();
  expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
  expect(sizes).toHaveLength(2);
  expect((await f.storage.get('scan', 'sim:test'))?.completeThroughMs).toBe(now);
  conflict = false;
  await f.sweep();
  expect((await f.storage.get('scan', 'sim:test'))?.completeThroughMs).toBe(feb);
  expect(await duePending(feb, count)).toHaveLength(count);
});

it('batches an incomplete listing with its alert and keeps both cursors', async () => {
  const f = setup();
  await f.start();
  f.clock.ms = feb;
  const items: RenewalRow[] = [];
  f.provider.listPayments = async () => providerOk({ complete: false, items });
  f.storage.duePending = async () => [];
  await f.sweep();
  f.clock.ms += 3 * HOUR;
  for (let i = 0; i < 499; i++) items.push(row(feb, String(i + 2)));
  const batches: PaymentsRecord[][] = [];
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    if (writes.some(w => w.type === 'pending' || w.type === 'scan')) batches.push([...writes]);
    return commit(writes);
  };
  await f.sweep();
  expect(batches.map(batch => batch.length)).toEqual([498, 3]);
  expect(batches[1]).toMatchObject([
    { type: 'pending' },
    { type: 'scan', completeThroughMs: now, historyCursorMs: now },
    { type: 'effect', task: { alert: { reason: 'listing_incomplete' } } },
  ]);
});

describe('ending for non-payment waits for payments already found', () => {
  async function outage(lookup: 'ok' | 'down') {
    const f = setup();
    await f.start();
    const paidEnd = (await f.subscriber()).subscriptions[0].paidEndMs!;
    f.rows.push(row(feb, '2'));
    if (lookup === 'down') f.provider.getPayment = async () => providerError('unavailable', 'down');
    // The worker returns after an outage longer than the unpaid limit.
    f.clock.ms = paidEnd + (policy.endUnpaidAfterDays + 5) * DAY;
    await f.sweep();
    return f;
  }

  it('admits a renewal charged during the outage before deciding non-payment', async () => {
    const f = await outage('ok');
    const sub = (await f.subscriber()).subscriptions[0];
    expect(f.calls.filter((c) => c.startsWith('cancel:'))).toEqual([]);
    expect(sub.stop).toBeNull();
    expect(sub.periods).toHaveLength(2);
  });

  it('does not end while a found renewal cannot be read yet', async () => {
    const f = await outage('down');
    let sub = (await f.subscriber()).subscriptions[0];
    expect(f.calls.filter((c) => c.startsWith('cancel:'))).toEqual([]);
    expect(sub.stop).toBeNull();
    f.provider.getPayment = async (p) => providerOk(f.rows.find((r) => r.payment.paymentId === p.seen.payment.paymentId)!);
    f.clock.ms += HOUR;
    await f.sweep();
    sub = (await f.subscriber()).subscriptions[0];
    expect(sub.stop).toBeNull();
    expect(sub.periods).toHaveLength(2);
  });

  it('does not end while the payment list is unreadable', async () => {
    const f = setup();
    await f.start();
    const paidEnd = (await f.subscriber()).subscriptions[0].paidEndMs!;
    f.provider.listPayments = async () => providerError('unavailable', 'down');
    f.clock.ms = paidEnd + (policy.endUnpaidAfterDays + 5) * DAY;
    await f.sweep();
    expect(f.calls.filter((c) => c.startsWith('cancel:'))).toEqual([]);
    expect((await f.subscriber()).subscriptions[0].stop).toBeNull();
  });

  /** A list that said "complete" had missed a renewal. It turns up between recording the stop and sending the cancel. */
  async function foundBeforeTheCancel(f: ReturnType<typeof setup>) {
    const paidEnd = (await f.subscriber()).subscriptions[0].paidEndMs!;
    f.clock.ms = paidEnd + (policy.endUnpaidAfterDays + 5) * DAY;
    const { commit } = f.storage;
    let found = false;
    f.storage.commit = async (writes) => {
      const ok = await commit.call(f.storage, writes);
      const stopped = writes.some((w) => w.type === 'subscriber' && w.subscriptions[0].stop?.reason === 'unpaid');
      if (ok && stopped && !found) {
        found = true;
        const s = await f.subscriber();
        const sub = s.subscriptions[0];
        const end = periodEnd(sub.schedule!, 2);
        const next = { ...sub, paidEndMs: end, periods: [...sub.periods, { ...sub.periods[0], paymentId: '2' }] };
        await commit.call(f.storage, [{ ...s, version: s.version + 1, subscriptions: [next] }]);
        f.clock.ms = paidEnd + DAY;
      }
      return ok;
    };
    await f.sweep();
    expect(found).toBe(true);
  }

  it('sends no cancel when a renewal is found after the unpaid stop was recorded', async () => {
    const f = setup();
    await f.start();
    await foundBeforeTheCancel(f);
    expect(f.calls.filter((c) => c.startsWith('cancel:'))).toEqual([]);
    expect((await f.subscriber()).subscriptions[0]).toMatchObject({ status: 'live', stop: null, order: { state: 'exists', retryAtMs: null } });
    await f.sweep();
    expect(f.calls.filter((c) => c.startsWith('cancel:'))).toEqual([]);
  });

  it('is not blocked by an unrelated payment of the same customer', async () => {
    const f = setup();
    await f.start();
    const paidEnd = (await f.subscriber()).subscriptions[0].paidEndMs!;
    const oneOff = row(feb, 'x');
    oneOff.recurringItemIds = [];
    f.rows.push(oneOff);
    f.clock.ms = paidEnd + (policy.endUnpaidAfterDays + 5) * DAY;
    await f.sweep();
    await f.sweep();
    expect(await f.storage.undecidedPending(f.subscriptions.account, 'c')).toHaveLength(1);
    expect((await f.subscriber()).subscriptions[0].stop).toMatchObject({ by: 'system', reason: 'unpaid' });
  });

  it('still ends an unpaid subscription once the list is read and nothing is pending', async () => {
    const f = setup();
    await f.start();
    const paidEnd = (await f.subscriber()).subscriptions[0].paidEndMs!;
    f.clock.ms = paidEnd + (policy.endUnpaidAfterDays + 5) * DAY;
    await f.sweep();
    await f.sweep();
    expect((await f.subscriber()).subscriptions[0].stop).toMatchObject({ by: 'system', reason: 'unpaid' });
  });
});
