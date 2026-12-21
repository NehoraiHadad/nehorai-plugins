import { createPayments, initialBalance } from '../src/core/index.js';
import { expect, it } from 'vitest';
import { account, fixture, input, listed, order, proof } from './runtime-fixture.js';

const resolution = { paymentKey: 'sim:test:1', action: 'fulfilled', by: 'operator', note: 'checked' } as const;

it.each([[499, 'ILS', 'wrong_amount'], [501, 'ILS', 'wrong_amount'], [500, 'USD', 'wrong_currency']] as const)(
  'refuses manual delivery of %i %s', async (amount, currency, reason) => {
    const f = fixture();
    await f.runtime.startCheckout(input);
    const row = listed('1', amount);
    row.payment.currency = currency;
    f.payments.push(row);
    await f.runtime.settle('a.1');
    expect(await f.runtime.resolveHold(resolution)).toEqual({ ok: false, reason });
    expect(await f.storage.openHolds(2)).toHaveLength(1);
    expect(await f.storage.get('effect', 'fulfil:' + resolution.paymentKey)).toBeNull();
  }
);

it('resolves one of two holds atomically with its grant, even when two people act together', async () => {
  const { runtime, payments, storage, sweep, grants, clock } = fixture();
  await runtime.startCheckout(input);
  for (const id of ['1', '2']) {
    const row = listed(id);
    row.payment.customerId = id;
    payments.push(row);
  }
  await runtime.settle('a.1');
  const keys = (await storage.openHolds(10)).map(({ id }) => id);
  expect(keys).toHaveLength(2);
  const results = await Promise.all(keys.map(async (paymentKey) => (await runtime.resolveHold({ ...resolution, paymentKey })).ok));
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = keys[results.indexOf(true)]!;
  const loser = keys[results.indexOf(false)]!;
  expect(await storage.openHolds(10)).toMatchObject([{ id: loser }]);
  expect(await storage.get('payment', winner)).toMatchObject({
    disposition: { status: 'held', hold: { resolution: { action: 'fulfilled', by: 'operator', note: 'checked', atMs: clock.ms } } },
  });
  // The resolution delivered before it returned. Nothing is left for the sweep.
  expect(await storage.get('effect', `fulfil:${winner}`)).toMatchObject({
    task: { kind: 'fulfil', checkoutId: 'a.1', order, account, payment: { amountMinor: 500 } },
    doneAtMs: clock.ms,
  });
  expect([...grants.values()]).toEqual([order]);
  expect(await storage.dueEffects(clock.ms, 10)).toEqual([]);
  await sweep();
  expect([...grants.values()]).toEqual([order]);
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: true, checkout: { state: 'paid' } });
  expect((await runtime.resolveHold({ ...resolution, paymentKey: winner, action: 'dismissed' })).ok).toBe(false);
});

it('refuses another fulfilment but can record a refund already made', async () => {
  const { runtime, payments, storage, grants, pages, observations, sweep } = fixture();
  await runtime.startCheckout(input);
  payments.push(listed('1'), listed('2'));
  await runtime.settle('a.1');
  const duplicate = { ...resolution, paymentKey: 'sim:test:2' };
  expect((await runtime.resolveHold(duplicate)).ok).toBe(false);
  // @ts-expect-error A note cannot establish a refund, including from untyped callers.
  expect((await runtime.resolveHold({ ...duplicate, action: 'refunded' })).ok).toBe(false);
  expect(await runtime.refunds.recordExternalRefund(duplicate.paymentKey, proof())).toMatchObject({ ok: true });
  expect((await runtime.resolveHold({ ...duplicate, action: 'dismissed' })).ok).toBe(false);
  expect(await storage.openHolds(10)).toEqual([]);
  expect(await storage.get('payment', duplicate.paymentKey)).toMatchObject({
    disposition: { hold: { resolution: { action: 'refunded' } } },
  });
  expect((await sweep()).effects).toBe(0);
  expect(grants.size).toBe(1);
  expect(pages).toHaveLength(1);
  expect(observations).toHaveLength(1);
});

it('requires a checkout for a grant but can dismiss a hold without one', async () => {
  const { storage, runtime, clock } = fixture();
  await storage.commit([
    {
      ...initialBalance(true),
      type: 'payment',
      id: resolution.paymentKey,
      version: 1,
      payment: listed().payment,
      account,
      checkoutId: null,
      disposition: { status: 'held', hold: { reason: 'unclear', heldAtMs: clock.ms, resolution: null } },
      recordedAtMs: clock.ms,
    },
  ]);
  expect((await runtime.resolveHold(resolution)).ok).toBe(false);
  expect(await storage.dueEffects(clock.ms, 10)).toEqual([]);
  expect((await runtime.resolveHold({ ...resolution, action: 'dismissed' })).ok).toBe(true);
});

it('cannot grant from an earlier page superseded by a new checkout', async () => {
  const { runtime, payments, provider, grants } = fixture();
  const open = provider.openPage;
  provider.openPage = async () => {
    throw new Error('crash');
  };
  await expect(runtime.startCheckout(input)).rejects.toThrow('crash');
  provider.openPage = open;
  expect(await runtime.startCheckout(input)).toEqual({ status: 'redirect', url: 'https://pay.example/pack/a.2' });
  payments.push(listed());
  await runtime.settle('a.1');
  expect((await runtime.resolveHold(resolution)).ok).toBe(false);
  expect(grants.size).toBe(0);
});

it('reopens a failed manual fulfilment and reports only the successful retry as delivered', async () => {
  const f = fixture();
  const attempts: string[] = [];
  f.handlers.fulfil = async ({ key }) => {
    attempts.push(key);
    if (attempts.length === 1) return { status: 'blocked', reason: 'stock lock expired' };
  };
  await f.runtime.startCheckout(input);
  f.payments.push(listed('1'), listed('1', 500, 'declined'));
  f.clock.ms += 10 * 24 * 60 * 60_000;
  await f.runtime.settle('a.1');
  expect((await f.runtime.resolveHold(resolution)).ok).toBe(true);
  await f.sweep();
  expect(await f.storage.openHolds(2)).toMatchObject([
    { disposition: { hold: { reason: 'blocked', detail: 'stock lock expired', resolution: null } } },
  ]);
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: false });
  expect((await f.runtime.resolveHold(resolution)).ok).toBe(true);
  await f.sweep();
  expect(new Set(attempts).size).toBe(2);
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  expect(f.closed).toEqual([]);
});

it('waits for the last hold and closes once even if two operators finish together', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  f.payments.push(listed('1', 499), listed('2', 499));
  await f.runtime.settle('a.1');
  expect(f.closed).toEqual([]);
  const [dismissed, refund] = await Promise.all([
    f.runtime.resolveHold({ ...resolution, action: 'dismissed' }),
    f.runtime.refunds.recordExternalRefund('sim:test:2', proof(499)),
  ]);
  expect(dismissed.ok).toBe(true);
  expect(refund).toMatchObject({ ok: true, reversal: { state: 'proven' } });
  await f.sweep();
  expect(f.closed).toEqual(['a.1']);
  f.payments.push(listed('3'));
  await f.runtime.settle('a.1');
  expect((await f.runtime.resolveHold({ ...resolution, paymentKey: 'sim:test:3' })).ok).toBe(false);
  expect(f.grants.size).toBe(0);
});

it('closes a paid order after a blocked grant and full proof without needing recovery', async () => {
  const f = fixture();
  const { storage, provider, handlers, clock } = f;
  handlers.fulfil = async () => ({ status: 'blocked', reason: 'order canceled' });
  const runtime = createPayments({ app: 'app', storage, provider, handlers, now: () => clock.ms });
  await runtime.startCheckout(input);
  f.payments.push(listed());
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: false });
  expect(await runtime.refunds.recordExternalRefund(resolution.paymentKey, proof(100))).toMatchObject({ ok: true, reversal: { state: 'proven' } });
  expect((await runtime.resolveHold(resolution)).ok).toBe(false);
  expect(await storage.get('effect', 'close:a.1')).toBeNull();
  expect(await runtime.refunds.recordExternalRefund(resolution.paymentKey, proof(400, 'rest'))).toMatchObject({
    ok: true,
    reversal: { state: 'proven' },
  });
  await f.sweep();
  expect(f.closed).toEqual(['a.1']);
  expect(await storage.openHolds(2)).toEqual([]);
});

it('treats a refusal without a reason as blocked', async () => {
  const f = fixture();
  f.handlers.fulfil = async () => ({ status: 'blocked' });
  await f.runtime.startCheckout(input);
  f.payments.push(listed());
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: false });
  await f.sweep();
  expect(await f.storage.openHolds(1)).toMatchObject([{ disposition: { hold: { reason: 'blocked', detail: 'delivery blocked' } } }]);
  expect(f.alerts).toContain('payment_held');
});

it('keeps a delivered order when close and recovery follow a lost completion', async () => {
  const f = fixture();
  let delivered = false;
  const events: string[] = [];
  f.handlers.fulfil = async () => {
    delivered = true;
  };
  f.handlers.close = async () => {
    events.push('close');
    if (!delivered) events.push('released');
  };
  const runtime = createPayments({
    app: 'app',
    storage: f.storage,
    provider: f.provider,
    handlers: f.handlers,
    now: () => f.clock.ms,
    refunds: {
      async reversed() {
        events.push('reversed');
      },
    },
  });
  await runtime.startCheckout(input);
  f.payments.push(listed());
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (rows) => {
    if (rows.some((r) => r.type === 'effect' && r.task.kind === 'fulfil' && r.doneAtMs !== null)) throw Error('lost completion');
    return commit(rows);
  };
  await expect(runtime.settle('a.1')).rejects.toThrow('lost completion');
  f.storage.commit = commit;
  expect(delivered).toBe(true);
  expect((await runtime.refunds.recordExternalRefund(resolution.paymentKey, proof())).ok).toBe(true);
  f.clock.ms += 6 * 60_000;
  for (let n = 0; n < 2; n++) await runtime.runDue({ limit: 10, deadlineMs: f.clock.ms + 60_000 });
  expect(events.sort()).toEqual(['close', 'reversed']);
});
