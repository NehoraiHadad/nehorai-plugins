import { initialBalance } from '../src/core/index.js';
import { expect, it } from 'vitest';
import { account, fixture, input, listed, order, proof } from './runtime-fixture.js';

const resolution = { paymentKey: 'sim:test:1', action: 'fulfilled', by: 'operator', note: 'checked' } as const;

it('resolves one of two holds atomically with its grant, even when two people act together', async () => {
  const { runtime, payments, storage, sweep, grants, clock } = fixture();
  await runtime.startCheckout(input);
  payments.push(listed('1', 499), listed('2', 499));
  await runtime.settle('a.1');
  const keys = (await storage.openHolds(10)).map(({ id }) => id);
  expect(keys).toHaveLength(2);
  const results = await Promise.all(keys.map((paymentKey) => runtime.resolveHold({ ...resolution, paymentKey })));
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = keys[results.indexOf(true)]!;
  const loser = keys[results.indexOf(false)]!;
  expect(await storage.openHolds(10)).toMatchObject([{ id: loser }]);
  expect(await storage.get('payment', winner)).toMatchObject({
    disposition: { status: 'held', hold: { resolution: { action: 'fulfilled', by: 'operator', note: 'checked', atMs: clock.ms } } },
  });
  expect(await storage.dueEffects(clock.ms, 10)).toMatchObject([{
    id: `fulfil:${winner}`, task: { kind: 'fulfil', checkoutId: 'a.1', order, account, payment: { amountMinor: 499 } },
  }]);
  await sweep();
  expect([...grants.values()]).toEqual([order]);
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: true, checkout: { state: 'paid' } });
  expect(await runtime.resolveHold({ ...resolution, paymentKey: winner, action: 'dismissed' })).toBe(false);
});

it('refuses another fulfilment but can record a refund already made', async () => {
  const { runtime, payments, storage, grants, pages, observations, sweep } = fixture();
  await runtime.startCheckout(input);
  payments.push(listed('1'), listed('2'));
  await runtime.settle('a.1');
  const duplicate = { ...resolution, paymentKey: 'sim:test:2' };
  expect(await runtime.resolveHold(duplicate)).toBe(false);
  // @ts-expect-error A note cannot establish a refund, including from untyped callers.
  expect(await runtime.resolveHold({ ...duplicate, action: 'refunded' })).toBe(false);
  expect(await runtime.refunds.recordExternalRefund(duplicate.paymentKey, proof())).toMatchObject({ok:true});
  expect(await runtime.resolveHold({ ...duplicate, action: 'dismissed' })).toBe(false);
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
  await storage.commit([{
    ...initialBalance(true), type: 'payment', id: resolution.paymentKey, version: 1, payment: listed().payment, account, checkoutId: null,
    disposition: { status: 'held', hold: { reason: 'unclear', heldAtMs: clock.ms, resolution: null } }, recordedAtMs: clock.ms,
  }]);
  expect(await runtime.resolveHold(resolution)).toBe(false);
  expect(await storage.dueEffects(clock.ms, 10)).toEqual([]);
  expect(await runtime.resolveHold({ ...resolution, action: 'dismissed' })).toBe(true);
});

it('cannot grant from an earlier page superseded by a new checkout', async () => {
  const { runtime, payments, provider, grants } = fixture();
  const open = provider.openPage;
  provider.openPage = async () => { throw new Error('crash'); };
  await expect(runtime.startCheckout(input)).rejects.toThrow('crash');
  provider.openPage = open;
  expect(await runtime.startCheckout(input)).toEqual({ status: 'redirect', url: 'https://pay.example/pack/a.2' });
  payments.push(listed());
  await runtime.settle('a.1');
  expect(await runtime.resolveHold(resolution)).toBe(false);
  expect(grants.size).toBe(0);
});
