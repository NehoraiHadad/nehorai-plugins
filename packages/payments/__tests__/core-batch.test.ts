import { expect, it, vi } from 'vitest';
import { fixture, input, listed, minute } from './runtime-fixture.js';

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

it('skips only the checkout settled by a return after listing but before its claim', async () => {
  const f = await due();
  f.observe.mockImplementationOnce(async batch => {
    const judge = await f.original(batch);
    f.payments.push(listed());
    await f.runtime.settle('1.1');
    return judge;
  });
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [] });
  expect(f.observations).toEqual(['1.1', '0.1', '2.1']);
  expect((await f.storage.get('checkout', '1.1'))?.state).toBe('paid');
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

it('finishes a started claim and stops claiming at the deadline', async () => {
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

it('continues claiming after a storage error', async () => {
  const f = await due();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async writes => {
    if (writes[0].id === '1.1') throw Error('claim failed');
    return commit(writes);
  };
  expect(await f.sweep()).toEqual({ checkouts: 2, effects: 0, errors: [{ id: '1.1', message: 'claim failed' }] });
  expect(f.observations).toEqual(['0.1', '2.1']);
  expect((await f.storage.get('checkout', '2.1'))?.lastReadComplete).toBe(true);
});

it('leaves everything due when the listing itself takes the remaining time', async () => {
  const f = await due();
  f.observe.mockImplementation(async batch => {
    f.clock.ms += minute;
    return f.original(batch);
  });
  expect((await f.sweep()).checkouts).toBe(0);
  expect(await f.storage.dueCheckouts(f.clock.ms, 3)).toHaveLength(3);
});

it('commits slow approvals one by one and resumes the remaining 25-checkout batch next run', async () => {
  const f = await due(Array(25).fill('test'));
  const start = f.clock.ms;
  f.observe.mockImplementation(async () => {
    const readAtMs = f.clock.ms;
    return async ({ id }) => {
      f.clock.ms += 13_000;
      f.observations.push(id);
      return { status: 'read', readAtMs, complete: true, payments: [listed(id)] };
    };
  });
  expect(await f.runtime.runDue({ limit: 25, deadlineMs: start + 150_000 })).toMatchObject({ checkouts: 12, errors: [] });
  const remaining = await f.storage.dueCheckouts(f.clock.ms, 25);
  expect(remaining).toHaveLength(13);
  for (const id of f.observations) {
    expect(await f.storage.get('checkout', id)).toMatchObject({ state: 'paid', lastReadAtMs: start });
  }
  expect(await f.runtime.runDue({ limit: 25, deadlineMs: f.clock.ms + 180_000 })).toMatchObject({ checkouts: 13, errors: [] });
  expect(f.observe).toHaveBeenCalledTimes(2);
  expect(f.observations.slice(12)).toEqual(remaining.map(c => c.id));
  expect(f.grants.size).toBe(25);
});

it('a crash after two commits leaves only the in-flight checkout leased', async () => {
  const f = await due(Array(5).fill('test'));
  f.observe.mockImplementationOnce(async batch => {
    const judge = await f.original(batch);
    return async c => {
      if (c.id === '2.1') {
        f.clock.ms += minute;
        throw Error('crash');
      }
      return judge(c);
    };
  });
  expect(await f.sweep()).toMatchObject({ checkouts: 2, errors: [{ id: '2.1', message: 'crash' }] });
  expect((await f.storage.dueCheckouts(f.clock.ms, 5)).map(c => c.id)).toEqual(['3.1', '4.1']);
  expect((await f.sweep()).checkouts).toBe(2);
  f.clock.ms += 4 * minute;
  expect((await f.sweep()).checkouts).toBe(1);
  expect(f.observations).toEqual(['0.1', '1.1', '3.1', '4.1', '2.1']);
});
