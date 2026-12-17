import { expect, it } from 'vitest';
import { periodEnd } from '../src/core/index.js';
import { DAY } from '../src/core/periods.js';
import { setup } from './subscription-runtime-fixture.js';
import { feb, input, item, row } from './subscriptions-fixture.js';

async function ambiguous() {
  const f = setup();
  await f.start();
  f.items.push({ ...item, id: 'extra' });
  f.clock.ms += DAY;
  await f.sweep();
  return f;
}

it('grants successive renewals only from the bound order while its duplicate is open', async () => {
  const f = await ambiguous();
  const first = (await f.subscriber()).subscriptions[0];
  for (const period of [1, 2]) {
    f.clock.ms = periodEnd(first.schedule!, period - 1) + DAY;
    f.rows.push(row(f.clock.ms, String(period + 1)));
    await f.sweep();
    expect((await f.subscriber()).subscriptions[0].periods).toHaveLength(period + 1);
  }
  expect(f.periods.size).toBe(3);
  expect(f.calls).toEqual([item.description]);
});

it('sends a charge from the unproven duplicate to a person', async () => {
  const f = await ambiguous();
  f.clock.ms = feb + DAY;
  f.rows.push({ ...row(), recurringItemIds: ['extra'] });
  await f.sweep();
  expect(f.periods.size).toBe(1);
  expect((await f.runtime.openHolds(5)).rows).toMatchObject([{ reason: 'unclear', renewal: null }]);
});

it('cancels only the bound item, keeping the other item under review', async () => {
  const f = await ambiguous();
  expect(await f.runtime.requestCancel('buyer', 1, 'user', 'stop')).toBe(true);
  await f.sweep();
  await f.sweep();
  expect(f.calls).toEqual([item.description, 'cancel:r']);
  const sub = (await f.subscriber()).subscriptions[0];
  expect(sub.order).toMatchObject({ recurringItemId: 'r', observedIds: ['extra'] });
  f.clock.ms = feb + DAY;
  await f.sweep();
  expect(await f.runtime.subscribe({ ...input, orderId: 'next', page: {} })).toEqual({ status: 'checking' });
  await f.runtime.requestErasure('buyer');
  await f.sweep();
  expect(f.quiet.size).toBe(0);
  f.items[1].status = 'ended';
  f.clock.ms += DAY;
  await f.sweep();
  expect(f.quiet.size).toBe(1);
});

it('keeps a recorded decision when a later subscription lists the same customer', async () => {
  const f = await ambiguous();
  const decision = { by: 'admin', note: 'verified both orders externally' };
  expect(await f.runtime.resolveOrder('buyer', 1, ['r', 'extra'], decision)).toBe(true);
  f.clock.ms = feb + DAY;
  await f.sweep();
  await f.runtime.subscribe({ ...input, orderId: 'next', page: {} });
  f.payments.splice(0, f.payments.length, row(f.clock.ms, '4'));
  f.provider.createOrder = async terms => {
    f.items.push({ ...item, id: 'new', description: terms.reference });
    return { ok: true, value: { recurringItemId: 'new' } };
  };
  await f.runtime.settle('next.1');
  await f.sweep();
  await f.sweep();
  const [old, current] = (await f.subscriber()).subscriptions;
  expect(current.order?.recurringItemId).toBe('new');
  expect(old.order).toMatchObject({ state: 'ended', observedIds: [], resolution: decision });
  expect(f.calls).toEqual([item.description]);
});

it('keeps a cancellation due when only the unproven item was listed', async () => {
  const f = await ambiguous();
  const original = f.items.shift()!;
  f.clock.ms += DAY;
  await f.runtime.requestCancel('buyer', 1, 'user', 'stop');
  await f.sweep();
  expect(f.calls).toEqual([item.description]);
  f.items.push(original);
  f.clock.ms += DAY;
  await f.sweep();
  expect(f.calls).toEqual([item.description, 'cancel:r']);
});
