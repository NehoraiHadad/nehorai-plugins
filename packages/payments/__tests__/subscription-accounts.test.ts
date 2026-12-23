import { expect, it } from 'vitest';
import type { Subscriber } from '../src/core/index.js';
import { account } from './runtime-fixture.js';
import { feb, row } from './subscriptions-fixture.js';
import { DAY } from '../src/core/periods.js';
import { setup } from './subscription-runtime-fixture.js';

const paypal = { provider: 'paypal', merchantAccount: 'merchant' };

/** Someone whose first subscription was on another account, so their record carries that one. */
async function boughtElsewhereFirst() {
  const f = setup();
  await f.subscribe();
  const s = await f.subscriber();
  const moved: Subscriber = { ...s, version: s.version + 1, account: paypal };
  expect(await f.storage.commit([moved])).toBe(true);
  f.payments.push(row(f.clock.ms, '1'));
  await f.runtime.settle('first.1');
  await f.sweep();
  await f.sweep();
  return f;
}

it('names the account on every new subscription', async () => {
  const f = setup();
  await f.subscribe();
  expect((await f.subscriber()).subscriptions[0].account).toEqual(account);
});

it('starts, bills and renews a subscription on an account other than the first one used', async () => {
  const f = await boughtElsewhereFirst();
  const live = await f.subscriber();
  expect(live.account).toEqual(paypal);
  expect(live.subscriptions[0]).toMatchObject({ status: 'live', order: { state: 'exists', recurringItemId: 'r' } });
  expect((await f.storage.get('attempt', live.subscriptions[0].order!.attemptKeys[0]))?.account).toEqual(account);

  f.rows.push(row(feb, '2'));
  f.clock.ms = feb + DAY;
  await f.sweep();
  await f.sweep();
  expect(f.periods).toEqual(new Set(['period_paid:sim:test:1', 'period_paid:sim:test:2']));
});
