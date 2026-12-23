import { manualRefunds } from '../src/core/refunds.js';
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
  // The kind is the app's own word. The core never reads it.
  await runtime.startCheckout({ ...input, account, order: { ...input.order, latePayment: 'grant' } });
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

it('alerts the owner about an unmatched webhook before acknowledging it, once', async () => {
  const f = await setup();
  expect(await f.hook()).toBe(true);
  expect(f.alerts).toEqual(['provider_event']);
  expect(await f.storage.get('effect', 'alert:event:paypal:merchant:E')).toMatchObject({ doneAtMs: f.clock.ms });
  expect(await f.hook()).toBe(true);
  await f.check();
  expect(f.alerts).toEqual(['provider_event']);
});
it('acknowledges a stored webhook even when its alert fails, and the sweep sends it', async () => {
  const f = await setup();
  const alert = f.handlers.alert;
  f.handlers.alert = async () => {
    throw Error('mail down');
  };
  expect(await f.hook()).toBe(true);
  expect(await f.storage.get('effect', 'alert:event:paypal:merchant:E')).toMatchObject({ doneAtMs: null, tries: 1 });
  f.handlers.alert = alert;
  f.clock.ms += minute;
  await f.check();
  expect(f.alerts).toEqual(['provider_event']);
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
  expect(await f.runtime.returnReported(paymentKey)).toBe(false);
  const before = await f.fact();
  await f.hook();
  expect(await f.runtime.returnReported(paymentKey)).toBe(true);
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
  // One alert for the one stored event, sent by the call that stored it.
  expect(f.alerts).toEqual(['provider_event']);
  expect(await f.storage.dueEffects(f.clock.ms, 100)).toEqual([]);
  f.clock.ms += 4 * DAY;
  await f.runtime.dailyCheck();
  expect(f.alerts).toEqual(['provider_event', 'event_overdue']);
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
        })
    );
  const work = f.settle();
  await vi.waitFor(() => expect(resume).toBeDefined());
  await expect(f.runtime.canGrant(paymentKey)).rejects.toThrow();
  f.clock.ms += 16 * minute;
  await f.runtime.dailyCheck();
  expect(f.alerts).toContain('read_stuck');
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
    ).ok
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

it('requires webhook configuration and recovery before opening a manual account', async () => {
  const f = await setup();
  const options = { provider: f.provider, app: 'app', storage: f.storage, handlers: f.handlers };
  expect(() => createPayments(options)).toThrow();
  expect(() =>
    createPayments({
      ...options,
      refunds: { reversed: f.reversed },
      provider: { ...f.provider, capabilities: { manualOnly: true } },
    })
  ).toThrow();
});

it('refuses to claim an inherited reservation on a manual account', async () => {
  const f = await setup();
  await f.settle();
  // Seed the historical reservation without applying today's provider rules.
  const legacy = { refunds: manualRefunds(f.storage, () => f.clock.ms, true) };
  const r = await legacy.refunds.requestRefund({
    paymentKey,
    requestId: 'prior',
    by: 'staff',
    reason: 'return',
    amountMinor: 100,
    currency: 'ILS',
  });
  if (!r.ok) throw Error(r.reason);
  expect((await f.runtime.refunds.claimRefund(r.reversal.id, 'staff')).ok).toBe(false);
});
it('holds off on the provider call when a mark cannot be opened', async () => {
  const f = await setup();
  f.storage.commit = async () => false;
  await expect(f.settle()).rejects.toThrow();
  expect(f.observe).not.toHaveBeenCalled();
  expect(f.post).not.toHaveBeenCalled();
});
it('does not send a stale capture claim', async () => {
  const f = await setup();
  f.state.rows = [];
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    const ok = await commit(writes);
    if (writes.some((w) => w.type === 'attempt' && w.state === 'sent')) f.clock.ms += minute;
    return ok;
  };
  await f.settle();
  await f.settle();
  expect(f.post).not.toHaveBeenCalled();
});
it('ties a desk booking to the evidence, then names that booking without recovering twice', async () => {
  const f = await setup();
  await f.settle();
  f.state.rows = [unclear];
  f.state.evidence = evidence;
  await f.settle();
  const eventId = (await f.events())[0].id;
  const context = await f.runtime.bookingContext(paymentKey);
  const answer = await f.runtime.refunds.recordExternalRefund(paymentKey, {
    ...proof(150, 'R'),
    factVersion: context!.factVersion,
    eventId,
  });
  if (!answer.ok) throw Error(answer.reason);
  expect(context!.fact).toMatchObject({ id: paymentKey, version: context!.factVersion });
  expect(await f.runtime.bookingContext(paymentKey)).toMatchObject({
    requiresChoice: true,
    bookings: [{ id: answer.reversal.id }],
  });
  await f.hook();
  expect(await f.runtime.markHandled('paypal:merchant:E', owner, answer.reversal.id)).toBe(true);
  expect(await f.runtime.listUnhandled()).toEqual([]);
  f.clock.ms += 8 * DAY;
  await f.check();
  expect((await f.storage.get('checkout', id))?.nextCheckAtMs).toBeNull();
  expect(f.reversed).toHaveBeenCalledOnce();
});
it('retries an interrupted fulfil after a refund event using the saved delivery answer', async () => {
  const f = await setup();
  const deliver = f.handlers.fulfil;
  f.handlers.fulfil = async (task) => {
    if (f.grants.has(task.key)) return;
    return deliver(task);
  };
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) =>
    writes.some((w) => w.type === 'effect' && w.task.kind === 'fulfil' && w.doneAtMs !== null) ? false : commit(writes);
  await f.settle();
  expect(f.grants.size).toBe(1);
  f.storage.commit = commit;
  await f.hook();
  f.clock.ms += 6 * minute;
  await f.check();
  expect((await f.settle())?.fulfilled).toBe(true);
  await f.runtime.refunds.recordExternalRefund(paymentKey, { ...proof(), factVersion: (await f.fact()).version });
  await f.check();
  expect(f.reversed).toHaveBeenCalledOnce();
});
it.each([false, true])('prevents a stale sale when the refund read finishes first=%s', async (refundFirst) => {
  const f = await setup();
  const start = f.clock.ms;
  let release!: () => void;
  f.observe.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            status: 'read',
            complete: true,
            readAtMs: start,
            payments: refundFirst ? [paid] : [unclear],
            evidence: refundFirst ? undefined : evidence,
          });
      })
  );
  const paused = f.runtime.settle(id);
  await vi.waitFor(() => expect(release).toBeDefined());
  f.clock.ms++;
  f.state.rows = refundFirst ? [unclear] : [paid];
  f.state.evidence = refundFirst ? evidence : undefined;
  await f.runtime.settle(id);
  release();
  await paused;
  f.clock.ms += 8 * DAY;
  await f.check();
  expect(f.grants.size).toBe(0);
  expect(await f.events()).toHaveLength(1);
});
it('retries the same fulfil while two clean reads are paused without saving a hold', async () => {
  const f = await setup();
  const releases: Array<() => void> = [];
  for (let i = 0; i < 2; i++)
    f.observe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ status: 'read', complete: true, readAtMs: f.clock.ms, payments: [paid] }));
        })
    );
  const paused = Promise.all([f.runtime.settle(id), f.runtime.settle(id)]);
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  await f.settle();
  expect(f.grants.size).toBe(0);
  expect((await f.fact()).disposition.status).toBe('fulfilled');
  releases.forEach((r) => r());
  await paused;
  f.clock.ms += 2 * minute;
  await f.check();
  expect(f.grants.size).toBe(1);
});
it('routes subscription reads and sweeps separately from PayPal', async () => {
  const { setup: subscription } = await import('./subscription-runtime-fixture.js');
  const { input: monthly } = await import('./subscriptions-fixture.js');
  const f = await setup();
  const sumit = subscription();
  const sumitAccount = { provider: 'sumit', merchantAccount: 'shop' };
  const reads: string[] = [];
  const runtime = createPayments({
    app: 'app',
    storage: f.storage,
    now: () => f.clock.ms,
    handlers: f.handlers,
    refunds: { reversed: f.reversed },
    subscriptions: { ...sumit.subscriptions, account: sumitAccount },
    subscriptionHandlers: {
      async periodPaid() {
        return 'granted';
      },
      async entitlement() {},
      async providerQuiet() {},
    },
    providers: [
      f.provider,
      {
        account: sumitAccount,
        openPage: fixture().provider.openPage,
        async observe() {
          return async (c) => {
            reads.push(c.id);
            return { status: 'read', complete: true, payments: [], readAtMs: f.clock.ms };
          };
        },
      },
    ],
  });
  await runtime.subscribe({ ...monthly, account: sumitAccount, page: 'monthly' });
  await runtime.settle('first.1');
  f.clock.ms += 6 * minute;
  await runtime.runDue({ limit: 50, deadlineMs: f.clock.ms + minute });
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(new Set(reads)).toEqual(new Set(['first.1']));
  expect(f.grants.size).toBe(1);
  expect(await f.storage.get('attempt', 'capture:first.1')).toBeNull();
});

it.each([true, false])('serializes two workers on one attempt, grant first=%s', async (grantedFirst) => {
  const f = await setup();
  let release!: () => void;
  let saved: 'delivered' | 'blocked' | undefined;
  let workers = 0;
  f.handlers.fulfil = async (task) => {
    const confirmed = await f.confirm();
    if (++workers === 1) {
      if (grantedFirst) saved = 'delivered';
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    // The app reads its saved answer before writing either result in the grant transaction.
    if (!saved) saved = confirmed && (await f.runtime.canGrant(paymentKey, f.storage)) ? 'delivered' : 'blocked';
    if (saved === 'blocked') return { status: 'blocked' };
    f.grants.set(task.key, task.order);
  };
  const first = f.settle();
  await vi.waitFor(() => expect(release).toBeDefined());
  await f.hook();
  f.clock.ms += 6 * minute;
  await f.check();
  release();
  await first;
  expect(workers).toBe(2);
  expect((await f.settle())?.fulfilled).toBe(grantedFirst);
  expect(f.grants.size).toBe(grantedFirst ? 1 : 0);
});

async function retiredSumit() {
  const f = fixture();
  const retired = { provider: 'sumit', merchantAccount: 'old' };
  await f.runtime.startCheckout({ ...input, account: retired });
  f.payments.push(listed('A'), listed('B'));
  const deliver = f.handlers.fulfil;
  f.handlers.fulfil = async () => {
    throw Error('retry');
  };
  await f.runtime.settle(id);
  f.handlers.fulfil = deliver;
  const runtime = createPayments({
    app: 'app',
    storage: f.storage,
    handlers: f.handlers,
    now: () => f.clock.ms,
    refunds: { async reversed() {} },
    providers: [{ ...f.provider, account, capabilities: { manualOnly: true, webhookId: 'WH' } }],
  });
  const check = () => runtime.runDue({ deadlineMs: f.clock.ms + minute, limit: 20 });
  return { ...f, runtime, check };
}

it('lists and resolves holds and delivers queued effects for unregistered SUMIT', async () => {
  const f = await retiredSumit();
  const holds = await f.runtime.openHolds(10);
  expect(holds.rows[0].actions).toContain('requestRefund');
  expect(holds.rows[0].account).toEqual({ provider: 'sumit', merchantAccount: 'old' });
  expect(await f.runtime.resolveHold({ paymentKey: 'sumit:old:B', action: 'dismissed', ...owner })).toEqual({ ok: true });
  f.clock.ms += 2 * minute;
  expect((await f.check()).errors).toEqual([]);
  expect(f.grants.has('fulfil:sumit:old:A')).toBe(true);
  await expect(f.runtime.settle(id)).rejects.toThrow('Unknown provider account');
});

it('keeps unregistered SUMIT external bookings, requests and claims available', async () => {
  const { refunds } = (await retiredSumit()).runtime;
  expect((await refunds.recordExternalRefund('sumit:old:A', proof(50))).ok).toBe(true);
  const r = await refunds.requestRefund({
    paymentKey: 'sumit:old:A',
    amountMinor: 50,
    currency: 'ILS',
    requestId: 'q',
    by: 'staff',
    reason: 'return',
  });
  if (!r.ok) throw Error(r.reason);
  expect((await refunds.claimRefund(r.reversal.id, 'staff')).ok).toBe(true);
});

it('still sends SUMIT reminders when the read mark query fails', async () => {
  const f = await retiredSumit();
  await f.storage.commit([
    {
      ...(await f.storage.get('checkout', id))!,
      version: (await f.storage.get('checkout', id))!.version + 1,
      nextCheckAtMs: null,
    },
  ]);
  // Seed through main's single-provider API independently of registry lookup.
  const before = createPayments({
    app: 'app',
    provider: f.provider,
    storage: f.storage,
    handlers: f.handlers,
    now: () => f.clock.ms,
    refunds: { async reversed() {} },
  });
  await before.refunds.recordExternalRefund('sumit:old:A', proof(100));
  f.clock.ms += DAY;
  f.storage.staleReadMarks = async () => {
    throw Error('marks offline');
  };
  const run = await f.check();
  expect(f.alerts).toContain('reversal_due');
  expect(run.errors).toContainEqual({ id: 'read mark reminders', message: 'marks offline' });
});

it('owner closure itself completes a paused fulfil as blocked before a clean read resumes', async () => {
  const f = await setup();
  let resume!: () => void;
  const clean = { status: 'read', complete: true, readAtMs: f.clock.ms, payments: [paid] } as const;
  f.observe.mockResolvedValueOnce({ ...clean, payments: [paid] }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resume = () => resolve({ ...clean, payments: [paid] });
      })
  );
  const work = f.settle();
  await vi.waitFor(() => expect(resume).toBeDefined());
  try {
    const key = 'fulfil:' + paymentKey;
    expect((await f.storage.get('effect', key))?.doneAtMs).toBeNull();
    f.clock.ms += 16 * minute;
    const [mark] = await f.storage.openReadMarks(account, 'O');
    await f.runtime.closeReadMark(mark.id, owner);
    expect((await f.fact()).disposition).toMatchObject({
      status: 'held',
      hold: { reason: 'blocked', detail: 'read_mark_closed' },
    });
    expect(await f.storage.get('effect', key)).toMatchObject({ result: 'blocked', doneAtMs: f.clock.ms });
  } finally {
    resume();
    await work;
  }
  expect(await f.events()).toEqual([]);
  expect(f.grants.size).toBe(0);
});

it.each(['read', 'webhook'])('refuses a futile release on prior %s evidence without handling it', async (source) => {
  const f = await setup();
  f.state.rows = [unclear];
  f.clock.ms += 8 * DAY;
  if (source === 'read') f.state.evidence = evidence;
  else await f.hook();
  await f.settle();
  f.clock.ms++;
  f.state.evidence = undefined;
  f.state.rows = [paid];
  expect((await f.runtime.resolveHold({ paymentKey, action: 'fulfilled', ...owner })).ok).toBe(false);
  expect(await f.runtime.listUnhandled()).toHaveLength(1);
  expect(await f.storage.get('effect', 'fulfil:' + paymentKey)).toBeNull();
  expect((await f.runtime.resolveHold({ paymentKey, action: 'dismissed', ...owner })).ok).toBe(true);
  expect(await f.runtime.listUnhandled()).toHaveLength(source === 'read' ? 0 : 1);
});

it('counts an open dispute in the overlap choice before an external refund', async () => {
  const f = await setup();
  await f.settle();
  const api = f.runtime.refunds;
  expect(
    (await api.recordChargeback(paymentKey, 'open', { ...proof(100, 'D'), factVersion: (await f.fact()).version })).ok
  ).toBe(true);
  expect
    .soft(await f.runtime.bookingContext(paymentKey))
    .toMatchObject({ requiresChoice: true, bookings: [{ state: 'open' }] });
  const p = { ...proof(50, 'R'), factVersion: (await f.fact()).version };
  expect((await api.recordExternalRefund(paymentKey, p)).ok).toBe(false);
  expect((await api.recordExternalRefund(paymentKey, { ...p, additional: true })).ok).toBe(true);
});

it('closes a thrown read but leaves a failed evidence write open', async () => {
  const f = await setup();
  await f.settle();
  f.observe.mockRejectedValueOnce(Error('offline'));
  await expect(f.confirm()).rejects.toThrow('offline');
  expect(await f.storage.openReadMarks(account, 'O')).toEqual([]);
  expect(await f.confirm()).toBe(true);
  f.state.evidence = evidence;
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => !writes.some((w) => w.type === 'providerEvent') && commit(writes);
  await expect(f.confirm()).rejects.toThrow('evidence');
  expect(await f.storage.openReadMarks(account, 'O')).toHaveLength(1);
});

it.each(['changed merchant', 'only SUMIT'])('keeps PayPal manual rules with %s registered', async (mode) => {
  const f = await setup();
  await f.settle();
  const runtime = createPayments({
    app: 'app', storage: f.storage, handlers: f.handlers, refunds: { reversed: f.reversed },
    providers: mode === 'changed merchant'
      ? [{ ...f.provider, account: { ...account, merchantAccount: 'replacement' } }]
      : [{ ...fixture().provider, account: { provider: 'sumit', merchantAccount: 'shop' } }],
  });
  const { refunds } = runtime;
  const request = { paymentKey, requestId: 'old', by: 'staff', reason: 'return', amountMinor: 50, currency: 'ILS' };
  const prior = await manualRefunds(f.storage, () => f.clock.ms, true).requestRefund(request);
  if (!prior.ok) throw Error(prior.reason);
  expect((await refunds.claimRefund(prior.reversal.id, 'staff')).ok).toBe(false);
  expect((await refunds.requestRefund({ ...request, requestId: 'new' })).ok).toBe(false);
  expect((await refunds.withdrawRefund(prior.reversal.id, 'staff')).ok).toBe(true);
  const version = (await f.fact()).version;
  expect((await refunds.recordExternalRefund(paymentKey, proof(150))).ok).toBe(false);
  expect((await refunds.recordExternalRefund(paymentKey, { ...proof(150), factVersion: version })).ok).toBe(true);
  const loss = { ...proof(400, 'loss'), additional: true, factVersion: (await f.fact()).version };
  expect((await refunds.recordChargeback(paymentKey, 'lost', loss)).ok).toBe(false);
  expect((await refunds.recordChargeback(paymentKey, 'lost', { ...loss, amountMinor: 100 })).ok).toBe(true);
});

it('keeps unregistered SUMIT outside the manual desk', async () => {
  const { runtime } = await retiredSumit();
  expect(await runtime.bookingContext('sumit:old:A')).toBeNull();
  expect((await runtime.refunds.recordExternalRefund('sumit:old:A', proof(100))).ok).toBe(true);
});

it('never routes a retired PayPal proof through the legacy single-provider fallback', async () => {
  const f = await setup();
  await f.settle();
  const runtime = createPayments({
    app: 'app', storage: f.storage, handlers: f.handlers, refunds: { reversed: f.reversed },
    provider: fixture().provider,
  });
  expect((await runtime.bookingContext(paymentKey))?.requiresChoice).toBe(false);
  await expect(runtime.confirmCapture(paymentKey)).rejects.toThrow('Unknown provider account');
});

it('says confirming while a sent capture is unanswered and the read shows no payment', async () => {
  const f = await setup();
  f.state.rows = [];
  let answer!: () => void;
  f.post.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      answer = resolve;
    });
    return { ok: true, value: { paymentId: 'C' } };
  });
  const returning = f.settle();
  await vi.waitFor(() => expect(answer).toBeDefined());
  const concurrent = (await f.runtime.settle(id))!;
  expect(concurrent.state).toBe('confirming');
  expect(concurrent.checkout.lastReadComplete).toBe(false);
  expect(concurrent.fulfilled).toBe(false);
  // The provider answers and the read shows the payment.
  f.state.rows = [paid];
  answer();
  await returning;
  const settled = (await f.runtime.settle(id))!;
  expect(settled.state).toBe('paid');
});

it.each([
  ['a complete read with no payment', { status: 'read', complete: true, payments: [] }, true, 'open'],
  ['an incomplete read', { status: 'read', complete: false, payments: [] }, false, 'unreachable'],
  ['an unreadable provider', { status: 'unreadable' }, false, 'unreachable'],
])('says what the read showed for a provider without a capture step: %s', async (_name, read, complete, state) => {
  const f = fixture();
  f.provider.observe = async () => async () => ({ readAtMs: f.clock.ms, ...read }) as CheckoutObservation;
  await f.runtime.startCheckout(input);
  const settled = (await f.runtime.settle('a.1'))!;
  expect(settled.state).toBe(state);
  expect(settled.checkout.state).toBe('open');
  expect(settled.checkout.lastReadComplete).toBe(complete);
});
