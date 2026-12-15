import { it, expect } from 'vitest';
import { createPayments, initialBalance, refundableBalance, type ReversedTask } from '../src/core/index.js';
import { DAY, HOUR } from '../src/core/periods.js';
import { fixture, input, listed, proof } from './runtime-fixture.js';

const paymentKey = 'sim:test:1';
const request = { paymentKey, requestId: 'r', by: 'admin', reason: 'cancel', amountMinor: 500, currency: 'ILS' };
async function sale(amount = 500) {
  const f = fixture();
  f.payments.push(listed('1', amount), listed('2'));
  await f.runtime.startCheckout(input);
  await f.runtime.settle('a.1');
  const fact = async () => (await f.storage.get('payment', paymentKey))!;
  return { ...f, api: f.runtime.refunds, fact };
}

it('records undelivered money without a recovery handler and refuses a possible delivery before reserving', async () => {
  const { storage, provider, handlers, fact } = await sale();
  const { refunds } = createPayments({ app: 'app', storage, provider, handlers });
  expect((await refunds.requestRefund(request))?.state).toBe('reversed_handler_required');
  expect((await refunds.recordExternalRefund(paymentKey, proof()))?.state).toBe('reversed_handler_required');
  expect(await storage.reversalsForPayment(paymentKey)).toEqual([]);
  expect(refundableBalance(await fact())).toBe(500);
  expect((await refunds.recordExternalRefund('sim:test:2', proof()))?.state).toBe('proven');
  expect(await storage.openHolds(5)).toEqual([]);
});

it('retains success across conflicting observations', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  f.payments.push(listed(), listed('1', 500, 'declined'));
  f.clock.ms += 100 * DAY;
  await f.runtime.settle('a.1');
  expect((await f.runtime.refunds.recordExternalRefund(paymentKey, proof()))?.state).toBe('proven');
});

it('preserves legacy checkout evidence when an operator dismisses an unclear hold', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  f.payments.push(listed(), listed('1', 500, 'declined'));
  f.clock.ms += 100 * DAY;
  await f.runtime.settle('a.1');
  const legacy = (await f.storage.get('payment', paymentKey))!;
  for (const field of Object.keys(initialBalance(true))) Reflect.deleteProperty(legacy, field);
  expect(await f.storage.commit([{ ...legacy, version: legacy.version + 1 }])).toBe(true);
  expect(await f.runtime.resolveHold({ paymentKey, action: 'dismissed', by: 'staff', note: 'reviewed' })).toBe(true);
  expect((await f.runtime.refunds.recordExternalRefund(paymentKey, proof()))?.state).toBe('proven');
});

it.each([
  { amountMinor: 0 },
  { amountMinor: -1 },
  { amountMinor: 0.5 },
  { amountMinor: 501 },
  { currency: 'USD' },
  { by: ' ' },
  { requestId: '' },
  { reason: '' },
])('refuses invalid reservation %o', async (change) => {
  const { api, fact } = await sale();
  expect(await api.requestRefund({ ...request, ...change })).toBeNull();
  expect(refundableBalance(await fact())).toBe(500);
});

it('replays identical requests and proof, including after lost commit answers', async () => {
  const { api, storage, fact, clock, sweep, alerts } = await sale();
  const lost = () => {
    const commit = storage.commit.bind(storage);
    storage.commit = async (records) => {
      storage.commit = commit;
      expect(await commit(records)).toBe(true);
      throw Error('lost');
    };
  };
  lost();
  await expect(api.requestRefund(request)).rejects.toThrow('lost');
  const r = (await api.requestRefund(request))!;
  expect(r.state).toBe('requested');
  expect(await api.requestRefund({ ...request, amountMinor: 1 })).toBeNull();
  expect(await api.requestRefund({ ...request, paymentKey: 'sim:test:2' })).toBeNull();
  expect(await api.claimRefund(r.id, '')).toBeNull();
  lost();
  await expect(api.claimRefund(r.id, 'one')).rejects.toThrow('lost');
  expect(await api.claimRefund(r.id, 'one')).toBeNull();
  expect(await api.withdrawRefund(r.id, 'two')).toBeNull();
  clock.ms += HOUR;
  await sweep();
  expect(await storage.get('reversal', r.id)).toMatchObject({ state: 'unknown', claimed: { by: 'one' } });
  expect(await api.claimRefund(r.id, 'two')).toBeNull();
  expect(await api.recordExternalRefund(paymentKey, proof())).toBeNull();
  expect(await api.recordProof(r.id, 'proven', proof(501))).toBeNull();
  expect(await api.recordProof(r.id, 'failed', { ...proof(), evidence: '' })).toBeNull();
  expect(refundableBalance(await fact())).toBe(0);
  lost();
  await expect(api.recordProof(r.id, 'proven', proof())).rejects.toThrow('lost');
  expect(await api.recordProof(r.id, 'proven', proof())).toMatchObject({ state: 'proven' });
  expect(await api.recordProof(r.id, 'failed', proof())).toBeNull();
  expect(await fact()).toMatchObject({ reversalVersion: 1, refundedMinor: 500, reservedMinor: 0 });
  clock.ms += DAY;
  await sweep();
  expect(alerts.filter((a) => a === 'reversal_due')).toHaveLength(2);
  expect(await api.recordCreditNote(r.id, { decision: 'not_required', by: 'staff', reason: ' ' })).toBeNull();
  expect(await api.recordCreditNote(r.id, { decision: 'not_required', by: 'staff', reason: 'reviewed' })).toMatchObject({ nextCheckAtMs: null });
  expect(await storage.dueReversals(clock.ms + DAY, 5)).toEqual([]);
});

it('withdraws only before dispatch and releases an unknown only on named failure proof', async () => {
  const { api, fact } = await sale();
  const r = (await api.requestRefund(request))!;
  expect(await api.withdrawRefund(r.id, 'admin')).toMatchObject({ state: 'failed' });
  expect(await api.claimRefund(r.id, 'admin')).toBeNull();
  const retry = (await api.requestRefund({ ...request, requestId: 'retry' }))!;
  await api.claimRefund(retry.id, 'operator');
  await api.markUnknown(retry.id);
  expect(await api.requestRefund({ ...request, requestId: 'again' })).toBeNull();
  expect(await api.recordProof(retry.id, 'failed', proof())).toMatchObject({ state: 'failed' });
  expect(refundableBalance(await fact())).toBe(500);
});

it('keeps a partial hold open, blocks resolution and claims each document once', async () => {
  const { api, runtime, storage } = await sale();
  const key = 'sim:test:2';
  const hold = { by: 'staff', paymentKey: key, note: 'review' };
  const r = (await api.requestRefund({ ...request, paymentKey: key, amountMinor: 120 }))!;
  expect(await runtime.resolveHold({ ...hold, action: 'dismissed' })).toBe(false);
  await api.claimRefund(r.id, 'one');
  await api.recordProof(r.id, 'proven', proof(120));
  expect(await storage.openHolds(5)).toHaveLength(1);
  expect(await runtime.resolveHold({ ...hold, action: 'dismissed' })).toBe(false);
  const next = (await api.recordExternalRefund(key, proof(380, 'return-2')))!;
  expect(await storage.openHolds(5)).toHaveLength(0);
  expect(await storage.get('effect', 'reversed:' + next.id)).toBeNull();
  const decision = { decision: 'issued', by: 'staff', documentId: 'unique' } as const;
  expect(await api.recordCreditNote(next.id, decision)).toBeTruthy();
  expect(await api.recordCreditNote(r.id, decision)).toBeNull();
  expect(await storage.get('reversal', r.id)).toMatchObject({ creditNote: null });
});

it('allows only a later proven checkout payment to be refunded', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  f.payments.push(listed('1', 500, 'unsure'));
  f.clock.ms += 100 * DAY;
  await f.runtime.settle('a.1');
  expect(await f.storage.get('payment', paymentKey)).toMatchObject({ succeeded: false });
  expect(await f.runtime.refunds.requestRefund(request)).toBeNull();
  const legacy = (await f.storage.get('payment', paymentKey))!;
  for (const field of Object.keys(initialBalance(true))) Reflect.deleteProperty(legacy, field);
  expect(await f.storage.commit([{ ...legacy, version: legacy.version + 1 }])).toBe(true);
  f.payments[0] = listed('1');
  await f.runtime.settle('a.1');
  expect(await f.runtime.refunds.requestRefund(request)).toMatchObject({ state: 'requested' });
  expect(await f.storage.get('payment', paymentKey)).toMatchObject({ ...initialBalance(true), reservedMinor: 500 });
});

it('records actual excess loss once, never offers a negative amount and alerts on incomplete recovery', async () => {
  const { api, fact, clock, storage, provider, handlers, alerts } = await sale();
  const effects: ReversedTask[] = [];
  const runtime = createPayments({
    app: 'app',
    storage,
    provider,
    handlers,
    now: () => clock.ms,
    refunds: {
      async reversed(task) {
        effects.push(task);
        return 'incomplete' as const;
      },
    },
  });
  const r = (await api.requestRefund(request))!;
  await api.claimRefund(r.id, 'staff');
  const dispute = proof(200, 'dispute');
  await api.recordChargeback(paymentKey, 'open', dispute);
  await api.recordProof(r.id, 'proven', proof());
  await api.recordChargeback(paymentKey, 'lost', dispute);
  expect(await api.recordChargeback(paymentKey, 'won', dispute)).toBeNull();
  await runtime.runDue({ limit: 50, deadlineMs: clock.ms + HOUR });
  await runtime.runDue({ limit: 50, deadlineMs: clock.ms + HOUR });
  expect(effects.map((e) => e.cumulativeMinor).sort()).toEqual([500, 700]);
  expect(refundableBalance(await fact())).toBe(0);
  expect(alerts).toContain('reversal_conflict');
  expect(alerts).toContain('recovery_incomplete');
  expect(await storage.get('effect', 'reversed:' + r.id)).not.toHaveProperty('recovery');
  expect((await runtime.settle('a.1'))?.fulfilled).toBe(false);
});
it('a racing retry sees the reservation that consumed the last balance', async () => {
  const { api, storage } = await sale();
  const get = storage.get.bind(storage);
  storage.get = async (type, id) => {
    const snapshot = await get(type, id);
    storage.get = get;
    expect(await api.requestRefund(request)).toBeTruthy();
    return snapshot;
  };
  expect(await api.requestRefund(request)).toMatchObject({ state: 'requested' });
  expect(await storage.reversalsForPayment(paymentKey)).toHaveLength(1);
});

it('cannot use one transaction as proof against two different payments', async () => {
  const { api, storage } = await sale();
  const ids = await Promise.all(
    [paymentKey, 'sim:test:2'].map(async (key, i) => {
      const r = (await api.requestRefund({ ...request, paymentKey: key, requestId: String(i) }))!;
      await api.claimRefund(r.id, 'staff');
      return r.id;
    })
  );
  const wins = await Promise.all(ids.map((id) => api.recordProof(id, 'proven', proof())));
  expect(wins.filter(Boolean)).toHaveLength(1);
  const facts = await Promise.all([paymentKey, 'sim:test:2'].map((id) => storage.get('payment', id)));
  expect(facts.map((f) => f!.reservedMinor).sort()).toEqual([0, 500]);
  expect(facts.map((f) => f!.refundedMinor).sort()).toEqual([0, 500]);
});

it('suppresses an undelivered fulfil after full proof even if the return worker crashed', async () => {
  const f = fixture();
  await f.runtime.startCheckout(input);
  f.payments.push(listed());
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    const ok = await commit(writes);
    if (ok && writes.some((r) => r.type === 'payment')) throw Error('lost acknowledgement');
    return ok;
  };
  await expect(f.runtime.settle('a.1')).rejects.toThrow('lost acknowledgement');
  f.storage.commit = commit;
  expect(await f.runtime.refunds.recordExternalRefund(paymentKey, proof())).toBeTruthy();
  await f.sweep();
  expect(f.grants.size).toBe(0);
  expect((await f.runtime.settle('a.1'))?.fulfilled).toBe(false);
});

it('losing the reminder query cannot strand a recovery effect', async () => {
  const { api, storage, sweep } = await sale();
  const r = (await api.recordExternalRefund(paymentKey, proof()))!;
  storage.dueReversals = async () => {
    throw Error('offline');
  };
  const run = await sweep();
  expect(run.errors).toContainEqual({ id: 'reversal reminders', message: 'offline' });
  expect((await storage.get('effect', 'reversed:' + r.id))!.doneAtMs).not.toBeNull();
});
it('refuses excess external refunds, including after a partial return', async () => {
  const { api, fact } = await sale();
  expect(await api.recordExternalRefund(paymentKey, proof(5000))).toBeNull();
  expect(await api.recordExternalRefund(paymentKey, proof(300))).toBeTruthy();
  expect(await api.recordExternalRefund(paymentKey, proof(201, 'other'))).toBeNull();
  expect((await fact()).refundedMinor).toBe(300);
});

it('releases unreturned principal and replays the original request and actual proof independently', async () => {
  const { api, fact, storage } = await sale();
  const r = (await api.requestRefund(request))!;
  await api.claimRefund(r.id, 'staff');
  expect(await api.recordProof(r.id, 'proven', proof(0))).toBeNull();
  expect(await api.recordProof(r.id, 'proven', proof(150))).toBeTruthy();
  expect(await api.recordProof(r.id, 'proven', proof(150))).toBeTruthy();
  expect(await api.recordProof(r.id, 'proven', proof(500))).toBeNull();
  expect(await api.requestRefund(request)).toMatchObject({ id: r.id });
  expect(refundableBalance(await fact())).toBe(350);
  expect((await storage.get('effect', 'reversed:' + r.id))?.task).toMatchObject({ amountMinor: 150 });
  await api.recordChargeback(paymentKey, 'open', proof(300, 'case'));
  expect(await api.recordChargeback(paymentKey, 'lost', proof(301, 'case'))).toBeNull();
  const lost = await api.recordChargeback(paymentKey, 'lost', proof(50, 'case'));
  expect(lost).toMatchObject({ openingProof: { amountMinor: 300 }, proof: { amountMinor: 50 } });
  expect(await fact()).toMatchObject({ disputedMinor: 0, chargedBackMinor: 50 });
  expect(refundableBalance(await fact())).toBe(300);
});

it('does not create a second identity for a dispute', async () => {
  const { api, storage } = await sale();
  expect(await api.recordChargeback(paymentKey, 'won', proof(50, 'case'))).toBeTruthy();
  expect(await storage.get('reversalClaim', 'sim:test:chargeback:case')).toBeNull();
});

it('alerts once per overlap even when proof and the credit note arrive separately', async () => {
  const { api, alerts, sweep } = await sale();
  const r = (await api.requestRefund(request))!;
  await api.claimRefund(r.id, 'staff');
  await api.recordChargeback(paymentKey, 'open', proof(100, 'case'));
  await api.recordProof(r.id, 'proven', proof());
  await api.recordChargeback(paymentKey, 'lost', proof(100, 'case'));
  await api.recordCreditNote(r.id, { by: 'staff', decision: 'issued', documentId: 'doc' });
  await sweep();
  expect(alerts.filter((a) => a === 'reversal_conflict')).toHaveLength(1);
});

it('refuses a proof dated in the future', async () => {
  const { api, clock } = await sale();
  const future = { ...proof(), effectiveAtMs: clock.ms + 1 };
  expect(await api.recordExternalRefund(paymentKey, future)).toBeNull();
  expect(await api.recordChargeback(paymentKey, 'open', future)).toBeNull();
});

it('caps opening and closing disputes independently of refunded principal', async () => {
  const { api, fact, storage } = await sale();
  for (const state of ['open', 'lost'] as const) {
    await api.recordChargeback(paymentKey, state, proof(5000, state));
    expect(await storage.reversalsForPayment(paymentKey)).toEqual([]);
  }
  await api.recordChargeback(paymentKey, 'open', proof(300, 'case'));
  await api.recordChargeback(paymentKey, 'open', proof(201, 'overlap'));
  expect((await fact()).disputedMinor).toBe(300);
  await api.recordChargeback(paymentKey, 'lost', proof(250, 'other'));
  await api.recordChargeback(paymentKey, 'lost', proof(300, 'case'));
  expect(await fact()).toMatchObject({ disputedMinor: 300, chargedBackMinor: 250 });
  await api.recordChargeback(paymentKey, 'lost', proof(250, 'case'));
  await api.recordChargeback(paymentKey, 'open', proof(1, 'extra'));
  expect(await fact()).toMatchObject({ disputedMinor: 0, chargedBackMinor: 500 });
  await api.recordExternalRefund(paymentKey, proof(500));
  expect(await fact()).toMatchObject({ refundedMinor: 500, chargedBackMinor: 500 });
});
