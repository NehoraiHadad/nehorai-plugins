import { it, expect } from 'vitest';
import type { PaymentsRecord, RenewalRow } from '../src/core/index.js';
import { DAY, HOUR } from '../src/core/periods.js';
import { providerOk, providerError } from '../src/types/provider-result.js';
import { now, feb, item, row } from './subscriptions-fixture.js';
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
