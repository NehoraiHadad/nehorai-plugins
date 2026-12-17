import { expect, it, vi } from 'vitest';
import { createPayments, startScan, type CheckoutProvider } from '../src/core/index.js';
import { providerError, providerOk, type ReadResult } from '../src/types/provider-result.js';
import { account, fixture, input, listed, minute } from './runtime-fixture.js';

const day = 24 * 60 * minute;
const refused = providerError('rejected', 'monthly quota exceeded');

function merchant() {
  const f = fixture();
  const keepAlive = vi.fn(async (): Promise<ReadResult<void>> => providerOk(undefined));
  const provider: CheckoutProvider<string> = { ...f.provider, account, keepAlive };
  const alert = vi.spyOn(f.handlers, 'alert');
  const options = { app: 'app', storage: f.storage, provider, handlers: f.handlers, now: () => f.clock.ms };
  const sweep = (keepAliveAfterMs?: number | false) =>
    createPayments({ ...options, keepAliveAfterMs }).runDue({ limit: 10, deadlineMs: f.clock.ms + minute });
  const activity = () => f.storage.get('providerActivity', 'sim:test');
  return { ...f, options, activity, provider, alert, keepAlive, sweep, runtime: createPayments(options) };
}

it('closes both concurrent refusals, queues one alert, and resets at Israel midnight', async () => {
  const f = fixture();
  const alert = vi.spyOn(f.handlers, 'alert');
  f.provider.openPage = async () => refused;
  f.clock.ms = Date.parse('2026-07-18T20:59:59Z');
  const open = (id: string, merchantAccount = 'test') =>
    f.runtime.startCheckout({ ...input, account: { ...account, merchantAccount }, order: { ...input.order, id } });
  expect(await Promise.all([open('a'), open('b')])).toEqual([{ status: 'could_not_open' }, { status: 'could_not_open' }]);
  for (const id of ['a', 'b']) expect(await f.storage.latestCheckout(id)).toMatchObject({ closedReason: 'not_opened' });
  await f.sweep();
  expect(f.closed.sort()).toEqual(['a.1', 'b.1']);
  expect(alert).toHaveBeenCalledExactlyOnceWith({
    key: 'alert:provider_rejected:sim:test:2026-07-18', account, reason: 'provider_rejected',
    detail: 'monthly quota exceeded', paymentId: null, checkoutId: null,
  });
  await open('c');
  await open('d', 'second');
  f.clock.ms += 1000;
  await open('e');
  await f.sweep();
  expect(alert.mock.calls.map(([a]) => a.key)).toEqual([
    'alert:provider_rejected:sim:test:2026-07-18',
    'alert:provider_rejected:sim:second:2026-07-18',
    'alert:provider_rejected:sim:test:2026-07-19',
  ]);
});

it.each(['unknown_outcome', 'invalid_request', 'not_sent'] as const)('does not alert on %s', async kind => {
  const f = fixture();
  f.provider.openPage = async () => providerError(kind, 'no link');
  expect(await f.runtime.startCheckout(input)).toEqual({ status: 'could_not_open' });
  await f.sweep();
  expect(f.alerts).toEqual([]);
  expect(await f.storage.get('providerActivity', 'sim:test')).toBeNull();
});

it('does not renew activity on a failed observation', async () => {
  const f = merchant();
  await f.runtime.startCheckout(input);
  await f.sweep();
  const before = await f.activity();
  f.clock.ms += 2 * day;
  f.provider.observe = async () => async () => ({ status: 'unreadable', readAtMs: f.clock.ms });
  await f.sweep();
  expect(await f.activity()).toEqual(before);
});

it('establishes activity, skips until day 100, then only one worker calls and renews the clock', async () => {
  const f = merchant();
  await f.sweep(false);
  expect(f.keepAlive).not.toHaveBeenCalled();
  await f.sweep();
  f.clock.ms += 100 * day - 1;
  await f.sweep();
  expect(f.keepAlive).toHaveBeenCalledTimes(1);
  f.clock.ms++;
  await Promise.all([f.sweep(), f.sweep()]);
  expect(f.keepAlive).toHaveBeenCalledTimes(2);
  expect(await f.activity()).toMatchObject({ lastSuccessAtMs: f.clock.ms, retryAtMs: null });
  f.clock.ms += day;
  await f.sweep();
  expect(f.keepAlive).toHaveBeenCalledTimes(2);
  await f.sweep(day);
  expect(f.keepAlive).toHaveBeenCalledTimes(3);
});

it('only counts successful sweep reads and writes at most once a day', async () => {
  const f = merchant();
  await f.runtime.startCheckout(input);
  await f.runtime.settle('a.1');
  expect(await f.activity()).toBeNull();
  f.clock.ms += 5 * minute;
  await f.sweep();
  const first = await f.activity();
  expect(first).toMatchObject({ version: 1, lastSuccessAtMs: f.clock.ms });
  f.clock.ms += 10 * minute;
  await f.sweep();
  expect(await f.activity()).toEqual(first);
  f.clock.ms += 100 * day;
  await f.sweep();
  expect(f.keepAlive).not.toHaveBeenCalled();
  expect(await f.activity()).toMatchObject({ version: 2, lastSuccessAtMs: f.clock.ms });
});

it('finishes purchase, settlement and queued delivery before touching a hanging activity store', async () => {
  const f = merchant();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const get = f.storage.get.bind(f.storage);
  f.storage.get = async (type, id) => {
    if (type === 'providerActivity') {
      started();
      await blocked;
    }
    return get(type, id);
  };
  expect(await f.runtime.startCheckout(input)).toMatchObject({ status: 'redirect' });
  f.payments.push(listed());
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  await f.runtime.startCheckout({ ...input, order: { ...input.order, id: 'b' } });
  f.payments.splice(0, 1, listed('2'));
  f.clock.ms += 5 * minute;
  const run = f.sweep();
  await waiting;
  expect(f.grants.size).toBe(2);
  release();
  expect((await run).errors).toEqual([]);
});

it('commits a refusal and close before a separate alert write fails', async () => {
  const f = fixture();
  f.provider.openPage = async () => refused;
  const commit = f.storage.commit.bind(f.storage);
  let durable = false;
  f.storage.commit = async writes => {
    if (writes.some(r => r.id.startsWith('alert:provider_rejected:'))) {
      durable = writes.length === 1 && (await f.storage.latestCheckout('a'))?.closedReason === 'not_opened'
        && (await f.storage.get('attempt', 'open_page:a.1'))?.state === 'failed';
      throw Error('no alerts');
    }
    return commit(writes);
  };
  expect(await f.runtime.startCheckout(input)).toEqual({ status: 'could_not_open' });
  expect(durable).toBe(true);
  await f.sweep();
  expect(f.closed).toEqual(['a.1']);
});

it('keeps opening and delivery independent of a failed activity write', async () => {
  const f = merchant();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    if (writes.some(r => r.type === 'providerActivity')) throw Error('clock unavailable');
    return commit(writes);
  };
  expect(await f.runtime.startCheckout(input)).toMatchObject({ status: 'redirect' });
  f.payments.push(listed());
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  await f.runtime.startCheckout({ ...input, order: { ...input.order, id: 'b' } });
  f.payments.splice(0, 1, listed('2'));
  f.clock.ms += 5 * minute;
  expect((await f.sweep()).errors).toEqual([{ id: 'sim:test', message: 'clock unavailable' }]);
  expect(f.grants.size).toBe(2);
  expect(f.keepAlive).not.toHaveBeenCalled();
});

it('counts a successful subscription scan even with checkout sales disabled', async () => {
  const f = merchant();
  await f.storage.commit([{ ...startScan(account, f.clock.ms), nextCheckAtMs: f.clock.ms }]);
  const unused = async (): Promise<never> => { throw new Error('unexpected call'); };
  const runtime = createPayments({
    ...f.options,
    subscriptions: {
      account, salesEnabled: false,
      policy: { graceDays: 3, endUnpaidAfterDays: 10, requestTimeoutMs: 5000, maxRunMs: minute },
      provider: {
        createOrder: unused, cancelOrder: unused, listOrders: unused, activePaymentMethod: unused, getPayment: unused,
        async listPayments() { return providerOk({ items: [], complete: true }); },
      },
    },
    subscriptionHandlers: { periodPaid: unused, entitlement: unused, providerQuiet: unused },
  });
  expect((await runtime.runDue({ limit: 10, deadlineMs: f.clock.ms + minute })).errors).toEqual([]);
  expect(f.keepAlive).not.toHaveBeenCalled();
  expect((await f.activity())?.lastSuccessAtMs).toBe(f.clock.ms);
});

it('shares a refusal alert with opening, even when keep-alive refuses first', async () => {
  const f = merchant();
  f.keepAlive.mockResolvedValue(refused);
  await f.sweep();
  expect(f.alert).not.toHaveBeenCalled();
  await f.sweep();
  expect(f.alert).toHaveBeenCalledWith(expect.objectContaining({ account, reason: 'provider_rejected', detail: refused.error.message }));
  f.provider.openPage = async () => refused;
  expect(await f.runtime.startCheckout(input)).toEqual({ status: 'could_not_open' });
  f.clock.ms += 5 * minute;
  await f.sweep();
  expect(f.alert).toHaveBeenCalledTimes(1);
  expect(f.keepAlive).toHaveBeenCalledTimes(1);
  expect((await f.activity())?.lastSuccessAtMs).toBeNull();
});

it('persists network backoff without counting a timeout as success or alerting', async () => {
  const f = merchant();
  f.keepAlive.mockResolvedValueOnce(providerError('unavailable', 'timeout'));
  expect((await f.sweep()).errors).toEqual([{ id: 'sim:test', message: 'timeout' }]);
  f.clock.ms += 5 * minute;
  await f.sweep();
  expect(f.keepAlive).toHaveBeenCalledTimes(1);
  expect((await f.activity())?.lastSuccessAtMs).toBeNull();
  f.clock.ms += day;
  await f.sweep();
  expect(f.keepAlive).toHaveBeenCalledTimes(2);
  expect((await f.activity())?.lastSuccessAtMs).toBe(f.clock.ms);
  expect(f.alerts).toEqual([]);
});
