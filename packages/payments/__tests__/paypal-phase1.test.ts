import { expect, it, vi } from 'vitest';
import { createPayments, type CheckoutProvider, type CheckoutObservation } from '../src/core/index.js';
import { fixture, input, listed, minute, proof } from './runtime-fixture.js';
import { DAY } from '../src/core/periods.js';

const account = { provider: 'paypal', merchantAccount: 'merchant' };
const paymentKey = 'paypal:merchant:C';
const id = 'a.1';
const owner = { by: 'owner', note: 'checked dashboard' };
const evidence = { digest: 'abc', refundId: 'R' };
const paid = listed('C');
const unclear = listed('C', 500, 'unsure');
async function setup() {
  const f = fixture();
  const { storage, clock } = f;
  const now = () => clock.ms;
  const state = { rows: [paid], evidence: undefined as typeof evidence | undefined };
  const observe = vi.fn(async (): Promise<CheckoutObservation> => ({
    status: 'read',
    complete: true,
    payments: state.rows,
    readAtMs: now(),
    evidence: state.evidence,
  }));
  const post = vi.fn(async () => ({ ok: true as const, value: { paymentId: 'C' } }));
  const provider: CheckoutProvider<string> = {
    account,
    capabilities: { manualOnly: true, webhookId: 'WH' },
    async openPage(c) {
      return { ok: true, value: { ...c.order, url: 'https://pay', expiresAtMs: c.page.expiresAtMs, providerOrderId: 'O' } };
    },
    async observe() {
      return observe;
    },
    async prepareCapture() {
      return { capture: state.rows.length ? undefined : post };
    },
  };
  const reversed = vi.fn(async () => {});
  const runtime = createPayments({
    app: 'app',
    storage,
    now,
    providers: [provider, { ...f.provider, account: input.account }],
    handlers: f.handlers,
    refunds: { reversed },
  });
  f.handlers.fulfil = async (task) => {
    if (task.account.provider === 'paypal' && !(await runtime.confirmCapture(task.paymentKey)))
      return { status: 'blocked', reason: 'provider_money_returned' };
    f.grants.set(task.key, task.order);
  };
  await runtime.startCheckout({ ...input, account, order: { ...input.order, kind: 'credit_pack', latePayment: 'grant' } });
  const settle = () => runtime.approveReference('app:a.1', account, 'O');
  const check = () => runtime.runDue({ limit: 100, deadlineMs: now() + minute });
  const confirm = () => runtime.confirmCapture(paymentKey);
  const events = () => storage.eventsForOrder(account, 'O');
  const fact = async () => (await storage.get('payment', paymentKey))!;
  const hook = () =>
    runtime.ingestProviderEvent({
      account,
      id: 'paypal:merchant:E',
      source: 'webhook',
      eventType: 'PAYMENT.REFUND.PENDING',
      kind: 'refund',
      captureId: 'C',
    });
  return { ...f, runtime, observe, state, post, provider, settle, check, confirm, events, fact, hook, reversed };
}

it('stores evidence before deciding, retries conflicts and ends the dismissed watch', async () => {
  const f = await setup();
  f.state.evidence = evidence;
  f.state.rows = [unclear];
  f.clock.ms += 8 * DAY; // main holds an unsure listing at watch end.
  const commit = f.storage.commit.bind(f.storage);
  let fails = 1;
  f.storage.commit = async (writes) => {
    if (writes.some((w) => w.type === 'providerEvent') && fails-- > 0) return false;
    if (writes.some((w) => w.type === 'payment')) expect(await f.events()).toHaveLength(1);
    return commit(writes);
  };
  await f.settle();
  expect(f.grants.size).toBe(0);
  expect((await f.runtime.resolveHold({ paymentKey, ...owner, action: 'dismissed' })).ok).toBe(true);
  f.clock.ms += 8 * DAY;
  expect((await f.settle())?.checkout.nextCheckAtMs).toBeNull();
  f.state.evidence = { ...evidence, digest: 'new' };
  expect((await f.settle())?.checkout.lastReadComplete).toBe(false);
});

it.each(['providerEvent', 'payment'])('fails closed when %s commit fails', async (type) => {
  const f = await setup();
  f.state.evidence = evidence;
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => (writes.some((w) => w.type === type) ? false : commit(writes));
  await expect(f.settle()).rejects.toThrow();
  expect(await f.fact()).toBeNull();
  expect(await f.events()).toHaveLength(type === 'payment' ? 1 : 0);
  f.storage.commit = commit;
  await f.hook();
  f.state.evidence = undefined;
  await f.settle();
  expect(f.grants.size).toBe(0);
});

it('retains prepare-only evidence and rejects a later clean sale', async () => {
  const f = await setup();
  f.provider.prepareCapture = async () => ({ evidence });
  await f.settle();
  expect(await f.events()).toHaveLength(1);
  expect(f.grants.size).toBe(0);
});
it('requires positive proof, retries pending and checks events again at grant', async () => {
  const f = await setup();
  await f.settle();
  f.state.rows = [unclear];
  await expect(f.confirm()).rejects.toThrow();
  expect(await f.events()).toEqual([]);
  for (const rows of [[], [listed('C', 500, 'declined')], [listed('B')], [listed('C', 300)]]) {
    f.state.rows = rows;
    expect(await f.confirm()).toBe(false);
  }
  f.state.rows = [paid];
  expect(await f.confirm()).toBe(true);
  const before = await f.fact();
  await f.hook();
  expect(await f.runtime.canGrant(paymentKey)).toBe(false);
  expect(await f.fact()).toEqual(before);
  expect(f.reversed).not.toHaveBeenCalled();
});
it('preserves unreadable order evidence even without a capture', async () => {
  const f = await setup();
  await f.settle();
  f.observe.mockResolvedValueOnce({ status: 'unreadable', readAtMs: f.clock.ms, evidence });
  expect(await f.confirm()).toBe(false);
  expect(await f.confirm()).toBe(false);
  expect(await f.events()).toHaveLength(1);
});
it('deduplicates concurrent evidence, closes both marks, reminds only until handled', async () => {
  const f = await setup();
  await f.settle();
  f.state.evidence = evidence;
  expect(await Promise.all([f.confirm(), f.confirm()])).toEqual([false, false]);
  expect(await f.storage.openReadMarks(account, 'O')).toEqual([]);
  expect(await f.storage.dueEffects(f.clock.ms, 100)).toHaveLength(1);
  f.clock.ms += 4 * DAY;
  await f.runtime.dailyCheck();
  expect(await f.storage.dueEffects(f.clock.ms, 100)).toHaveLength(2);
  await f.runtime.markHandled((await f.events())[0].id, owner);
  f.state.rows = [unclear];
  f.clock.ms += 5 * DAY;
  expect((await f.settle())?.checkout.nextCheckAtMs).toBeNull();
});
it('stuck mark blocks a grant, alerts, and owner closure holds a paused fulfil without dropping evidence', async () => {
  const f = await setup();
  let resume!: () => void;
  f.observe
    .mockImplementationOnce(async () => ({ status: 'read', complete: true, readAtMs: f.clock.ms, payments: [paid] }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = () => resolve({ status: 'unreadable', evidence, readAtMs: f.clock.ms });
        }),
    );
  const work = f.settle();
  await vi.waitFor(() => expect(resume).toBeDefined());
  await expect(f.runtime.canGrant(paymentKey)).rejects.toThrow();
  f.clock.ms += 16 * minute;
  await f.runtime.dailyCheck();
  expect(await f.storage.dueEffects(f.clock.ms, 100)).toContainEqual(
    expect.objectContaining({ task: expect.objectContaining({ kind: 'alert' }) }),
  );
  await f.runtime.closeReadMark((await f.storage.openReadMarks(account, 'O'))[0].id, owner);
  resume();
  await work;
  expect(await f.events()).toHaveLength(1);
  expect((await f.fact()).disposition.status).toBe('held');
  expect(f.grants.size).toBe(0);
});
it('requires a fresh successful read to release pending money', async () => {
  const f = await setup();
  f.state.rows = [unclear];
  f.clock.ms += 8 * DAY;
  await f.settle();
  const release = () => f.runtime.resolveHold({ paymentKey, ...owner, action: 'fulfilled' });
  expect((await release()).ok).toBe(false);
  f.state.rows = [paid];
  expect((await release()).ok).toBe(true);
  expect((await f.fact()).succeeded).toBe(true);
});
it.each(['lost', 'succeeded', 'sent'])('captures once, alerts on %s and extends the owner watch', async (mode) => {
  const f = await setup();
  f.state.rows = [];
  let resume!: () => void;
  if (mode === 'lost') f.post.mockRejectedValueOnce(Error('lost'));
  if (mode === 'sent')
    f.post.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { ok: true, value: { paymentId: 'C' } };
    });
  const work = f.settle();
  if (mode === 'sent') await vi.waitFor(() => expect(resume).toBeDefined());
  else await work;
  await f.settle();
  expect(await f.runtime.cancel('a')).toBe('not_settled');
  f.clock.ms += 16 * minute;
  await f.check();
  expect(f.alerts).toContain('capture_pending');
  f.clock.ms += 8 * DAY;
  const start = f.clock.ms;
  expect(await f.runtime.notCaptured(id, owner)).toBe(true);
  expect(await f.runtime.cancel('a')).toBe('not_settled');
  resume?.();
  await work;
  for (const days of [1, 3, 7]) {
    const c = (await f.settle())!.checkout;
    expect(c.closedReason).toBe('unpaid');
    expect(c.nextCheckAtMs).toBe(start + days * DAY);
    f.clock.ms = start + days * DAY;
  }
  f.state.rows = [paid];
  await f.check();
  expect(f.grants.size).toBe(1);
  expect(f.post).toHaveBeenCalledTimes(1);
});
it.each([
  [true, false],
  [false, true],
  [false, false],
])('binds desk versions, choice and shared ceiling %s %s', async (first, second) => {
  const f = await setup();
  await f.settle();
  const api = f.runtime.refunds;
  expect(
    (
      await api.requestRefund({
        paymentKey,
        requestId: 'r',
        by: 'admin',
        reason: 'return',
        amountMinor: 500,
        currency: 'ILS',
      })
    ).ok,
  ).toBe(false);
  const book = (refund: boolean, version: number, reference: string, extra = false, amount = 150) => {
    const p = { ...proof(amount, reference), factVersion: version, additional: extra };
    return refund ? api.recordExternalRefund(paymentKey, p) : api.recordChargeback(paymentKey, 'lost', p);
  };
  const v = (await f.fact()).version;
  const answers = await Promise.all(['A', 'B'].map((r) => book(first, v, r)));
  expect(answers.filter((a) => a.ok)).toHaveLength(1);
  const ref = answers[0].ok ? 'A' : 'B';
  expect((await book(first, v, ref)).ok).toBe(true);
  const next = (await f.fact()).version;
  expect((await book(!first, next, ref, true)).ok).toBe(false);
  expect((await book(second, next, 'C')).ok).toBe(false);
  expect((await book(second, next, 'C', true, 400)).ok).toBe(false);
  expect((await book(second, next, 'C', true)).ok).toBe(true);
  await f.check();
  expect(f.reversed).toHaveBeenCalledTimes(2);
});
it('routes a mixed batch by account', async () => {
  const f = await setup();
  await f.runtime.startCheckout({ ...input, order: { ...input.order, id: 'b' } });
  f.clock.ms += 6 * minute;
  await f.check();
  expect(f.observations).toEqual(['b.1']);
  expect(f.grants.size).toBe(1);
});
