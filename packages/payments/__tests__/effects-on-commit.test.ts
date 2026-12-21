import { expect, it, vi } from 'vitest';
import { createPayments, type ReversedTask } from '../src/core/index.js';
import { accepted, fixture, input, listed, minute, proof } from './runtime-fixture.js';

const paymentKey = 'sim:test:1';
const reversalId = 'sim:test:external:return-1';
const effectId = 'reversed:' + reversalId;

/** A delivered sale, and a runtime whose reversed handler the test controls. */
async function sale(reversed: (task: ReversedTask & { key: string }) => Promise<void>) {
  const f = fixture();
  f.payments.push(listed());
  await f.runtime.startCheckout(input);
  await f.runtime.settle('a.1');
  const handler = vi.fn(reversed);
  const runtime = createPayments({
    app: 'app',
    storage: f.storage,
    provider: f.provider,
    handlers: f.handlers,
    now: () => f.clock.ms,
    refunds: { reversed: handler },
  });
  const sweep = () => runtime.runDue({ deadlineMs: f.clock.ms + minute, limit: 10 });
  return { ...f, runtime, handler, sweep };
}

it('runs the reversal an owner recorded before the call returns', async () => {
  const f = await sale(async () => {});
  const reversal = accepted(await f.runtime.refunds.recordExternalRefund(paymentKey, proof()));
  expect(reversal.state).toBe('proven');
  expect(f.handler).toHaveBeenCalledTimes(1);
  expect(f.handler).toHaveBeenCalledWith(expect.objectContaining({ key: effectId, reversalId, cumulativeMinor: 500 }));
  expect(await f.storage.get('effect', effectId)).toMatchObject({ doneAtMs: f.clock.ms, tries: 1 });
  expect(await f.sweep()).toEqual({ checkouts: 0, effects: 0, errors: [] });
  expect(f.handler).toHaveBeenCalledTimes(1);
});

it('answers with the committed decision when the handler fails, and the sweep retries it', async () => {
  let fail = true;
  const f = await sale(async () => {
    if (fail) throw Error('app store down');
  });
  expect(accepted(await f.runtime.refunds.recordExternalRefund(paymentKey, proof())).state).toBe('proven');
  expect(f.handler).toHaveBeenCalledTimes(1);
  expect(await f.storage.get('effect', effectId)).toMatchObject({
    doneAtMs: null,
    tries: 1,
    lastError: 'app store down',
    dueAtMs: f.clock.ms + minute,
  });
  fail = false;
  f.clock.ms += minute;
  expect(await f.sweep()).toEqual({ checkouts: 0, effects: 1, errors: [] });
  expect(f.handler).toHaveBeenCalledTimes(2);
  expect(await f.storage.get('effect', effectId)).toMatchObject({ doneAtMs: f.clock.ms, tries: 2 });
});

it('answers when the storage fails while running the effect, and leaves it for the sweep', async () => {
  const f = await sale(async () => {});
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (records) => {
    if (records.some((r) => r.type === 'effect' && r.id === effectId && r.version === 2)) throw Error('database disconnected');
    return commit(records);
  };
  expect(accepted(await f.runtime.refunds.recordExternalRefund(paymentKey, proof())).state).toBe('proven');
  expect(f.handler).not.toHaveBeenCalled();
  f.storage.commit = commit;
  expect(await f.storage.dueEffects(f.clock.ms, 10)).toMatchObject([{ id: effectId, tries: 0 }]);
  expect(await f.sweep()).toEqual({ checkouts: 0, effects: 1, errors: [] });
  expect(f.handler).toHaveBeenCalledTimes(1);
});

it('does not run a done effect again when the same proof is replayed', async () => {
  const f = await sale(async () => {});
  const first = accepted(await f.runtime.refunds.recordExternalRefund(paymentKey, proof()));
  const again = accepted(await f.runtime.refunds.recordExternalRefund(paymentKey, proof()));
  expect(again).toEqual(first);
  expect(f.handler).toHaveBeenCalledTimes(1);
});

it('runs the effect once while the sweep looks at it during the inline run', async () => {
  let release!: () => void;
  const f = await sale(() => new Promise<void>((resolve) => (release = resolve)));
  const call = f.runtime.refunds.recordExternalRefund(paymentKey, proof());
  await vi.waitFor(() => expect(f.handler).toHaveBeenCalledTimes(1));
  // The inline run holds the lease: the sweep does not take it.
  expect(await f.sweep()).toEqual({ checkouts: 0, effects: 0, errors: [] });
  release();
  expect((await call).ok).toBe(true);
  expect(await f.sweep()).toEqual({ checkouts: 0, effects: 0, errors: [] });
  expect(f.handler).toHaveBeenCalledTimes(1);
});

it('runs the effect once when the sweep claims it before the inline run', async () => {
  const f = await sale(async () => {});
  const commit = f.storage.commit.bind(f.storage);
  let swept: Awaited<ReturnType<typeof f.sweep>> | null = null;
  f.storage.commit = async (records) => {
    // The inline claim is about to be written: the sweep wins the race first.
    if (!swept && records.some((r) => r.type === 'effect' && r.id === effectId && r.version === 2)) {
      f.storage.commit = commit;
      swept = await f.sweep();
    }
    return commit(records);
  };
  expect((await f.runtime.refunds.recordExternalRefund(paymentKey, proof())).ok).toBe(true);
  expect(swept).toEqual({ checkouts: 0, effects: 1, errors: [] });
  expect(f.handler).toHaveBeenCalledTimes(1);
  expect(await f.storage.get('effect', effectId)).toMatchObject({ tries: 1 });
});

it('runs the alert of a refused second proof against a reservation right away', async () => {
  const f = await sale(async () => {});
  const request = { paymentKey, requestId: 'r', by: 'admin', reason: 'cancel', amountMinor: 500, currency: 'ILS' };
  accepted(await f.runtime.refunds.requestRefund(request));
  expect(await f.runtime.refunds.recordExternalRefund(paymentKey, proof())).toEqual({ ok: false, reason: 'refused' });
  expect(f.alerts).toEqual(['reversal_conflict']);
  expect(await f.storage.dueEffects(f.clock.ms, 10)).toEqual([]);
});

it('runs the close of a cancelled checkout right away', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  expect(await f.runtime.cancel('a')).toBe('canceled');
  expect(f.closed).toEqual(['a.1']);
  expect(await f.storage.dueEffects(f.clock.ms, 10)).toEqual([]);
});
