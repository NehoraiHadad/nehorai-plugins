import { expect, it } from 'vitest';
import type { PaymentsStorage } from '../src/core/index.js';
import { fixture, input, listed, minute, order } from './runtime-fixture.js';

// A database failure can lose either the write or just its answer.
function interrupt(storage: PaymentsStorage, at: number, wrote: boolean) {
  const commit = storage.commit.bind(storage);
  storage.commit = async (writes) => {
    if (--at !== 0) return commit(writes);
    if (wrote) await commit(writes);
    throw new Error('database disconnected');
  };
}

for (const wrote of [false, true]) {
  it.each([1, 2])(`resumes opening after failure at commit %i (written: ${wrote})`, async (at) => {
    const { storage, runtime, pages } = fixture();
    interrupt(storage, at, wrote);
    await expect(runtime.startCheckout(input)).rejects.toThrow('database disconnected');
    expect(pages).toHaveLength(at - 1);
    const retry = await runtime.startCheckout(input);
    const first = (at === 1 && !wrote) || (at === 2 && wrote);
    expect(retry).toEqual({ status: 'redirect', url: `https://pay.example/pack/a.${first ? 1 : 2}` });
    expect(new Set(pages).size).toBe(pages.length);
  });

  it.each([1, 2, 3])(`recovers a payment, claim or completion at commit %i (written: ${wrote})`, async (at) => {
    const { storage, runtime, payments, handlers, clock, sweep } = fixture();
    await runtime.startCheckout(input);
    payments.push(listed());
    const calls: string[] = [];
    handlers.fulfil = async ({ key }) => { calls.push(key); };
    interrupt(storage, at, wrote);
    await expect(runtime.settle('a.1')).rejects.toThrow('database disconnected');
    const key = 'fulfil:sim:test:1';
    expect(calls).toEqual(at === 3 ? [key] : []);
    await sweep();
    if (at === 2 && wrote) expect(calls).toEqual([]);
    if (at === 3) expect(calls).toEqual([key]);
    clock.ms += 6 * minute;
    await sweep();
    expect(calls).toEqual(at === 3 && !wrote ? [key, key] : [key]);
    expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  });
}

it('recovers a crash during a provider call from the committed attempt', async () => {
  const { runtime, provider, storage, clock, sweep, closed } = fixture();
  provider.openPage = async () => { throw new Error('crash'); };
  await expect(runtime.startCheckout(input)).rejects.toThrow('crash');
  expect(await storage.get('attempt', 'open_page:a.1')).toMatchObject({ state: 'sent' });
  clock.ms += 121 * minute;
  expect(await sweep()).toEqual({ checkouts: 1, effects: 1, errors: [] });
  expect(closed).toEqual(['a.1']);
});

it('continues past a crashed observation and waits for the lease to expire', async () => {
  const { runtime, provider, clock, sweep, storage } = fixture();
  await runtime.startCheckout(input);
  await runtime.startCheckout({ ...input, account: { ...input.account, merchantAccount: 'other' }, order: { ...order, id: 'b' } });
  const observe = provider.observe;
  provider.observe = async (checkouts) => {
    const judge = await observe(checkouts);
    return async checkout => {
      if (checkout.id === 'a.1') throw new Error('crash');
      return judge(checkout);
    };
  };
  clock.ms += 5 * minute;
  expect(await sweep()).toEqual({ checkouts: 1, effects: 0, errors: [{ id: 'a.1', message: 'crash' }] });
  expect(await storage.dueCheckouts(clock.ms, 10)).toEqual([]);
  expect(await storage.get('checkout', 'b.1')).toMatchObject({ lastReadComplete: true });
  provider.observe = observe;
  clock.ms += 5 * minute;
  expect((await storage.dueCheckouts(clock.ms, 10)).map(c => c.id)).toEqual(['a.1']);
  expect(await sweep()).toEqual({ checkouts: 1, effects: 0, errors: [] });
  clock.ms += 5 * minute;
  expect(await sweep()).toEqual({ checkouts: 2, effects: 0, errors: [] });
});

it('records a failed grant, honours backoff and retries the same key', async () => {
  const { runtime, storage, clock, payments, handlers, grants, sweep } = fixture();
  await runtime.startCheckout(input);
  payments.push(listed());
  const fulfil = handlers.fulfil;
  handlers.fulfil = async () => { throw new Error('busy'); };
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: false });
  expect(await storage.get('effect', 'fulfil:sim:test:1')).toMatchObject({ tries: 1, lastError: 'busy', dueAtMs: clock.ms + minute });
  expect((await sweep()).effects).toBe(0);
  clock.ms += minute;
  expect((await sweep()).errors).toEqual([{ id: 'fulfil:sim:test:1', message: 'busy' }]);
  clock.ms += 2 * minute;
  handlers.fulfil = fulfil;
  expect((await sweep()).effects).toBe(1);
  expect([...grants.keys()]).toEqual(['fulfil:sim:test:1']);
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: true });
});

it('leaves later items unclaimed at the deadline and isolates a failed effect commit', async () => {
  const { runtime, storage, clock, sweep, handlers, closed } = fixture();
  const close = handlers.close!;
  // Each cancel runs its close at once. Fail those runs, so the three closes wait for the sweep.
  handlers.close = async () => {
    throw Error('close later');
  };
  for (const id of ['a', 'b', 'c']) {
    await runtime.startCheckout({ ...input, order: { ...order, id } });
    await runtime.cancel(id);
  }
  clock.ms += minute;
  handlers.close = async (task) => {
    await close(task);
    clock.ms += minute;
  };
  expect(await runtime.runDue({ deadlineMs: clock.ms, limit: 10 })).toEqual({ checkouts: 0, effects: 0, errors: [] });
  expect(await sweep()).toEqual({ checkouts: 0, effects: 1, errors: [] });
  expect((await storage.dueEffects(clock.ms, 10)).map((e) => e.tries)).toEqual([1, 1]);
  interrupt(storage, 1, false);
  expect(await sweep()).toEqual({ checkouts: 0, effects: 1, errors: [{ id: 'close:b.1', message: 'database disconnected' }] });
  expect(closed).toEqual(['a.1', 'c.1']);
  expect((await sweep(1)).effects).toBe(1);
  expect(closed).toEqual(['a.1', 'c.1', 'b.1']);
});
