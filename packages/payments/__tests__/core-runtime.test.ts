import { expect, it } from 'vitest';
import { providerError } from '../src/types/provider-result.js';
import { fixture, input, listed, order } from './runtime-fixture.js';

it('rechecks a payable page before reuse, a change of terms and cancellation', async () => {
  const { runtime, pages, payments, grants, provider } = fixture();
  const link = await runtime.startCheckout(input);
  expect(link).toEqual({ status: 'redirect', url: 'https://pay.example/pack/a.1' });
  expect(await runtime.startCheckout(input)).toEqual(link);
  expect(await runtime.startCheckout({ ...input, order: { ...order, amountMinor: 1 } })).toEqual({ status: 'order_changed' });
  const observe = provider.observe;
  provider.observe = async () => async () => ({ status: 'unreadable', readAtMs: 1_800_000_000_000 });
  expect(await runtime.startCheckout(input)).toEqual({ status: 'checking' });
  provider.observe = observe;
  payments.push(listed());
  expect(await runtime.cancel(order.id)).toBe('already_paid');
  expect(await runtime.startCheckout(input)).toEqual({ status: 'already_paid' });
  expect([...grants.values()]).toEqual([order]);
  expect(pages).toEqual(['app:a.1']);
});

it('cancels once and holds a payment found later', async () => {
  const { runtime, payments, grants, storage, sweep, closed } = fixture();
  await runtime.startCheckout(input);
  expect(await runtime.cancel('a')).toBe('canceled');
  expect(await runtime.cancel('a')).toBe('already_closed');
  expect(await runtime.startCheckout(input)).toEqual({ status: 'closed' });
  payments.push(listed());
  await runtime.settle('a.1');
  await sweep();
  expect(closed).toEqual(['a.1']);
  expect(grants.size).toBe(0);
  expect(await storage.openHolds(1)).toMatchObject([{ disposition: { hold: { reason: 'late' } } }]);
});

it('ignores foreign and missing references and reports the webhook grant on return', async () => {
  const { runtime, observations, payments, grants } = fixture();
  await runtime.startCheckout(input);
  for (const ref of ['other:a.1', 'app:bad', null, 'app:a.7']) expect(await runtime.settleReference(ref)).toBeNull();
  expect(observations).toEqual([]);
  payments.push(listed());
  expect(await runtime.settleReference('app:a.1')).toMatchObject({ fulfilled: true, checkout: { state: 'paid' } });
  expect(await runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  expect([...grants.keys()]).toEqual(['fulfil:sim:test:1']);
});

it('never sends a buyer to a page paid while the opening answer was in flight', async () => {
  const { runtime, provider, payments, grants, pages, storage } = fixture();
  const open = provider.openPage;
  provider.openPage = async (checkout, page) => {
    const answer = await open(checkout, page);
    payments.push(listed());
    await runtime.settleReference(checkout.reference);
    return answer;
  };
  expect(await runtime.startCheckout(input)).toEqual({ status: 'already_paid' });
  expect(pages).toEqual(['app:a.1']);
  expect(grants.size).toBe(1);
  expect(await storage.get('attempt', 'open_page:a.1')).toMatchObject({ state: 'succeeded' });
});

it('watches a lost page answer and checks for a payment before replacing it', async () => {
  const { runtime, storage, provider, payments } = fixture();
  provider.openPage = async () => providerError('unknown_outcome', 'timeout');
  expect(await runtime.startCheckout(input)).toEqual({ status: 'could_not_open' });
  expect(await storage.get('attempt', 'open_page:a.1')).toMatchObject({ state: 'unknown' });
  expect(await storage.latestCheckout('a')).toMatchObject({ state: 'opening', page: { url: null } });
  payments.push(listed());
  expect(await runtime.startCheckout(input)).toEqual({ status: 'already_paid' });
});

it('redecides concurrent settlements without a second listing or grant', async () => {
  const { runtime, storage, payments, observations } = fixture();
  await runtime.startCheckout(input);
  payments.push(listed(), listed('2'));
  const results = await Promise.all([runtime.settle('a.1'), runtime.settleReference('app:a.1')]);
  expect(results.map((r) => r?.checkout.winningPaymentId)).toEqual(['1', '1']);
  expect(observations).toEqual(['a.1', 'a.1']);
  expect(await storage.get('effect', 'fulfil:sim:test:1')).toMatchObject({ tries: 1 });
  expect(await storage.openHolds(10)).toMatchObject([{ id: 'sim:test:2' }]);
});

it('keeps an elsewhere conflict across another refusal on the same listing', async () => {
  const { runtime, storage, observations, alerts, payments, grants } = fixture();
  await runtime.startCheckout(input);
  await runtime.startCheckout({ ...input, order: { ...order, id: 'b' } });
  payments.push(listed());
  await runtime.settle('a.1');
  payments.push(listed('2'));
  const commit = storage.commit.bind(storage);
  let tries = 0;
  storage.commit = async (writes) => ++tries === 2 ? false : commit(writes);
  expect(await runtime.settle('b.1')).toMatchObject({ checkout: { winningPaymentId: '2' }, fulfilled: true });
  expect(observations).toEqual(['a.1', 'b.1']);
  expect(alerts).toEqual(['payment_recorded_elsewhere']);
  expect(grants.size).toBe(2);
});

it('bounds conflicts and never repeats an observation or page call', async () => {
  const { runtime, pages, observations, storage } = fixture();
  const commit = storage.commit.bind(storage);
  let commits = 0;
  storage.commit = async (writes) => [1, 3].includes(++commits) ? false : commit(writes);
  expect(await runtime.startCheckout(input)).toMatchObject({ status: 'redirect' });
  expect(pages).toEqual(['app:a.1']);
  storage.commit = async () => false;
  await expect(runtime.settle('a.1')).rejects.toThrow('Could not settle');
  expect(observations).toEqual(['a.1']);
});
