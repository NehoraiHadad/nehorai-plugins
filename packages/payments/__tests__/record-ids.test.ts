import { expect, it } from 'vitest';
import { InMemoryPaymentsStorage, checkoutId, checkoutsOf, isProviderQuiet, parsePaymentKey, paymentKey, scanId, startScan, type Checkout } from '../src/core/index.js';
import { setup } from './subscription-runtime-fixture.js';
import { DAY } from '../src/core/periods.js';

const account = { provider: 'sumit', merchantAccount: '7' };

it('reads back the payment key it writes, also when the id holds a colon', () => {
  for (const paymentId of ['1', 'a:b']) expect(parsePaymentKey(paymentKey(account, paymentId))).toEqual({ account, paymentId });
  for (const key of ['', 'sumit', 'sumit:7', 'sumit:7:', ':7:1', 'sumit::1']) expect(parsePaymentKey(key)).toBeNull();
});

it('names the scan the core starts', () => {
  expect(startScan(account, 0).id).toBe(scanId(account));
});

it('lists the checkouts of an order, the newest first', async () => {
  const storage = new InMemoryPaymentsStorage();
  const row = (sequence: number) => ({ type: 'checkout', id: checkoutId('o', sequence), version: 1, sequence, order: { id: 'o' }, payments: [] }) as unknown as Checkout;
  await storage.commit([row(1), row(2), row(3)]);
  expect((await checkoutsOf(storage, 'o')).map((c) => c.sequence)).toEqual([3, 2, 1]);
  expect((await checkoutsOf(storage, 'o', 2)).map((c) => c.sequence)).toEqual([3, 2]);
  expect(await checkoutsOf(storage, 'none')).toEqual([]);
});

it('says when an erased subscriber can no longer be billed', async () => {
  const f = setup();
  await f.start();
  expect(await isProviderQuiet(f.storage, 'buyer')).toBe(false);
  await f.runtime.requestErasure('buyer');
  expect(await isProviderQuiet(f.storage, 'buyer')).toBe(false);
  for (let i = 0; i < 5; i++) {
    f.clock.ms += DAY;
    await f.sweep();
  }
  expect(await isProviderQuiet(f.storage, 'buyer')).toBe(true);
});
