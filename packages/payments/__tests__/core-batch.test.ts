import { expect, it, vi } from 'vitest';
import { fixture, input, minute } from './runtime-fixture.js';

async function due(accounts = ['test', 'test', 'test']) {
  const f = fixture();
  for (const [i, merchantAccount] of accounts.entries()) {
    await f.runtime.startCheckout({ ...input, account: { ...input.account, merchantAccount }, order: { ...input.order, id: String(i) } });
  }
  f.clock.ms += 5 * minute;
  const original = f.provider.observe;
  const observe = vi.spyOn(f.provider, 'observe');
  return { ...f, original, observe };
}

it('leases individually and excludes a lost claim from the listing', async () => {
  const f = await due();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => writes[0].id === '1.1' ? false : commit(writes);
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [] });
  expect(f.observe).toHaveBeenCalledTimes(1);
  expect(f.observations).toEqual(['0.1', '2.1']);
});

it('finishes the other decisions after a commit error and retries the failed lease', async () => {
  const f = await due();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    const c = writes[0];
    if (c.type === 'checkout' && c.id === '1.1' && c.lastReadComplete) throw Error('failed');
    return commit(writes);
  };
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [{ id: '1.1', message: 'failed' }] });
  expect(f.observations).toEqual(['0.1', '1.1', '2.1']);
  expect(await f.storage.dueCheckouts(f.clock.ms, 10)).toEqual([]);
  f.storage.commit = commit;
  f.clock.ms += 5 * minute;
  expect((await f.sweep()).checkouts).toBe(1);
  expect(f.observations.at(-1)).toBe('1.1');
});

it('separates accounts, even for interleaved due times', async () => {
  const f = await due(['one', 'two', 'one', 'two']);
  expect((await f.sweep()).checkouts).toBe(4);
  expect(f.observe.mock.calls.map(([batch]) => batch.map(c => c.account.merchantAccount))).toEqual([['one', 'one'], ['two', 'two']]);
});

it('finishes all started claims and stops claiming at the deadline', async () => {
  const f = await due();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    if (writes[0].id === '1.1') f.clock.ms += minute;
    return commit(writes);
  };
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [] });
  expect(f.observations).toEqual(['0.1', '1.1']);
  expect((await f.storage.dueCheckouts(f.clock.ms, 10)).map(c => c.id)).toEqual(['2.1']);
});

it('continues claiming after a storage error and commits the rest after a slow read', async () => {
  const f = await due();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    if (writes[0].id === '1.1') throw Error('claim failed');
    return commit(writes);
  };
  f.observe.mockImplementation(async batch => {
    const results = await f.original(batch);
    f.clock.ms += minute;
    return results;
  });
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [{ id: '1.1', message: 'claim failed' }] });
  expect(f.observations).toEqual(['0.1', '2.1']);
  expect((await f.storage.get('checkout', '2.1'))?.lastReadComplete).toBe(true);
});
