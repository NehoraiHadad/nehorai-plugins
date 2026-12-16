import { expect, it } from 'vitest';
import { createPayments, DEFAULT_CHECKOUT_POLICY } from '../src/core/index.js';
import { fixture, input, listed, minute } from './runtime-fixture.js';

const day = 24 * 60;

function timeline() {
  const f = fixture();
  const start = f.clock.ms;
  const reads: number[] = [];
  const observe = f.provider.observe;
  f.provider.observe = async (checkouts) => {
    reads.push((f.clock.ms - start) / minute);
    return observe(checkouts);
  };
  const at = (minutes: number) => { f.clock.ms = start + minutes * minute; };
  async function sweep(from: number, through: number) {
    for (let m = from; m <= through; m += 5) {
      at(m);
      const result = await f.sweep();
      if (result.errors.length) throw new Error(JSON.stringify(result.errors));
    }
  }
  return { ...f, at, sweep, reads };
}

it.each([
  { valid: 30, payable: [5, 15, 30] },
  { valid: 10, payable: [5] },
  { valid: 120, payable: [5, 15, 30, 120] },
])('checks an abandoned $valid minute page through expiry + 7 days', async ({ valid, payable }) => {
  const f = timeline();
  await f.runtime.startCheckout({ ...input, validForMs: valid * minute });
  await f.sweep(0, valid + 55);
  expect(f.closed).toEqual([]);
  await f.sweep(valid + 60, valid + 8 * day);
  expect(f.reads).toEqual([...payable, valid + 15, valid + 60, valid + day, valid + 3 * day, valid + 7 * day]);
  expect(f.closed).toEqual(['a.1']);
  expect(await f.storage.latestCheckout('a')).toMatchObject({ closedReason: 'unpaid', nextCheckAtMs: null });
});

it('uses the actual expiry, even if it crosses the first slot in either direction', async () => {
  for (const [requested, actual, expected] of [[1, 60, 5], [60, 1, 16]]) {
    const f = fixture();
    const open = f.provider.openPage;
    f.provider.openPage = async (checkout, page) => {
      const answer = await open(checkout, page);
      if (answer.ok) answer.value.expiresAtMs = f.clock.ms + actual * minute;
      return answer;
    };
    await f.runtime.startCheckout({ ...input, validForMs: requested * minute });
    expect((await f.storage.latestCheckout('a'))?.nextCheckAtMs).toBe(f.clock.ms + expected * minute);
  }
});

it('settles a paid return immediately, then watches from expiry even after another webhook', async () => {
  const f = timeline();
  await f.runtime.startCheckout(input);
  await f.sweep(0, 5);
  f.at(7);
  f.payments.push(listed());
  expect(await f.runtime.settle('a.1')).toMatchObject({ fulfilled: true });
  await f.sweep(10, day);
  f.at(day + 1);
  await f.runtime.settleReference('app:a.1');
  await f.sweep(day + 5, 8 * day);
  expect(f.reads).toEqual([5, 7, day + 1, 60 + day, 60 + 3 * day, 60 + 7 * day]);
  expect(f.grants.size).toBe(1);
});

it('preserves a future slot across a slow webhook and consumes a slot only once when due', async () => {
  const f = timeline();
  await f.runtime.startCheckout(input);
  const observe = f.provider.observe;
  f.provider.observe = async (checkouts) => {
    const answer = await observe(checkouts);
    f.at(5);
    return answer;
  };
  f.at(3);
  await f.runtime.settleReference('app:a.1');
  f.provider.observe = observe;
  await f.sweep(5, 10);
  f.at(15);
  await f.runtime.settle('a.1');
  await f.sweep(15, 30);
  expect(f.reads).toEqual([3, 5, 15, 30]);
});

it('retries failed, partial and still undecided reads each sweep, then resumes the fixed slots', async () => {
  const f = timeline();
  await f.runtime.startCheckout(input);
  const observe = f.provider.observe;
  f.provider.observe = async (checkouts) => {
    const answer = await observe(checkouts);
    if (f.reads.length === 1) return async () => ({ status: 'unreadable', readAtMs: f.clock.ms });
    if (f.reads.length === 2) return async () => ({ readAtMs: f.clock.ms, status: 'read', payments: [listed('1', 500, 'unsure')], complete: false });
    return answer;
  };
  await f.sweep(0, 15);
  f.payments.push(listed('1', 500, 'declined'));
  await f.sweep(20, 60);
  expect(f.reads).toEqual([5, 10, 15, 20, 30]);
});

it('retries a failed late listing the next day without moving the last slot', async () => {
  const f = timeline();
  await f.runtime.startCheckout(input);
  await f.sweep(0, 60 + day);
  const observe = f.provider.observe;
  f.provider.observe = async () => async () => ({ status: 'unreadable', readAtMs: f.clock.ms });
  f.at(60 + 3 * day);
  expect((await f.runtime.runDue({ limit: 10, deadlineMs: f.clock.ms + minute })).checkouts).toBe(1);
  f.provider.observe = observe;
  await f.sweep(65 + 3 * day, 60 + 7 * day);
  expect(f.reads.slice(-2)).toEqual([60 + 4 * day, 60 + 7 * day]);
});

it('uses custom offset lists for the first read, closure and the end of the watch', async () => {
  const { storage, provider, handlers, clock } = fixture();
  const policy = { ...DEFAULT_CHECKOUT_POLICY, afterOpenMs: [minute], afterExpiryMs: [60 * minute], lateWatchMs: [2 * day * minute] };
  const runtime = createPayments({ app: 'app', storage, provider, handlers, policy, now: () => clock.ms });
  const start = clock.ms;
  await runtime.startCheckout(input);
  for (const m of [1, 120, 60 + 2 * day]) {
    clock.ms = start + m * minute;
    expect((await storage.latestCheckout('a'))?.nextCheckAtMs).toBe(clock.ms);
    await runtime.runDue({ limit: 10, deadlineMs: clock.ms + minute });
  }
  expect((await storage.latestCheckout('a'))?.nextCheckAtMs).toBeNull();
});

it('keeps every slot through seven days for every phase of a five-minute cron', async () => {
  const slots = [5, 15, 30, 120, 360, day, 3 * day, 7 * day];
  for (const offset of [0, 1, minute, 2 * minute, 3 * minute, 4 * minute, 5 * minute - 1]) {
    const f = timeline();
    await f.runtime.startCheckout({ ...input, validForMs: 7 * day * minute });
    const start = f.clock.ms;
    for (const slot of slots) {
      const due = start + slot * minute;
      expect((await f.storage.latestCheckout('a'))?.nextCheckAtMs).toBe(due);
      f.clock.ms = due + offset - 5 * minute;
      expect((await f.runtime.runDue({ limit: 1, deadlineMs: f.clock.ms + minute })).checkouts).toBe(0);
      f.clock.ms += 5 * minute;
      expect((await f.runtime.runDue({ limit: 1, deadlineMs: f.clock.ms + minute })).checkouts).toBe(1);
    }
    expect(f.reads).toEqual(slots.map(slot => (slot * minute + offset) / minute));
  }
});
