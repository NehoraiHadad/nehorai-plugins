import { it, expect } from 'vitest';
import {
  createPayments,
  claimEffect,
  type SubscriptionProvider,
  type GrantResult,
  type RecurringItem,
  type RenewalRow,
  type PaymentsRecord,
} from '../src/core/index.js';
import { providerOk, providerError } from '../src/types/provider-result.js';
import { accepted, account, fixture, minute, proof } from './runtime-fixture.js';
import { now, feb, policy, input, item, row } from './subscriptions-fixture.js';
import { DAY, HOUR } from '../src/core/periods.js';

function setup(recovery=true) {
  const f = fixture();
  const { clock, storage, payments, handlers } = f;
  clock.ms = now;
  const rows: RenewalRow[] = [];
  const items: RecurringItem[] = [];
  const calls: string[] = [];
  const grants = new Set<string>();
  const quiet = new Set<string>();
  const delivered = new Map<string, GrantResult>();
  const state = { erased: false, last: -1, saveCard: false };
  const provider: SubscriptionProvider = {
    async createOrder(terms) {
      calls.push(terms.reference);
      items.push({ ...item, description: terms.reference });
      return providerOk({ recurringItemId: 'r' });
    },
    async cancelOrder(id, customerId) {
      expect(customerId).toBe('c');
      calls.push('cancel:' + id);
      Object.assign(
        items.find((i) => i.id === id)!,
        { status: 'canceled', providerStatus: 9 }
      );
      return providerError('unknown_outcome', 'lost');
    },
    async listOrders() {
      return providerOk([...items]);
    },
    async listPayments(from, through) {
      return providerOk({
        items: rows.filter((r) => {
          const t = Date.parse(r.payment.date!);
          return t >= from && t <= through;
        }),
        complete: true,
      });
    },
    async getPayment(pending) {
      const id = pending.seen.payment.paymentId;
      return providerOk(rows.find((r) => r.payment.paymentId === id)!);
    },
  };
  const subscriptions = { policy, provider, account, salesEnabled: true };
  const runtime = createPayments({
    app: 'app',
    ...(recovery ? {refunds: { async reversed() {} }} : {}),
    storage,
    handlers,
    now: () => clock.ms,
    subscriptions,
    provider: {
      observe: f.provider.observe,
      async openPage(c, page: { saveCard?: boolean }) {
        state.saveCard = !!page.saveCard;
        return f.provider.openPage(c, 'monthly');
      },
    },
    subscriptionHandlers: {
      async periodPaid({ key, sequence, period }) {
        if (delivered.has(key)) return delivered.get(key)!;
        const index = sequence * 100 + period;
        const result = state.erased ? 'blocked' : index < state.last ? 'superseded' : 'granted';
        if (result === 'granted') {
          grants.add(key);
          state.last = index;
        }
        delivered.set(key, result);
        return result;
      },
      async entitlement() {},
      async providerQuiet({ key }) {
        quiet.add(key);
      },
    },
  });
  const subscribe = () => runtime.subscribe({ ...input, page: {} });
  const sweep = () => runtime.runDue({ deadlineMs: clock.ms + HOUR, limit: 50 });
  const subscriber = async () => (await storage.get('subscriber', 'buyer'))!;
  const pay = async () => {
    await subscribe();
    payments.push(row(now, '1'));
    await runtime.settle('first.1');
  };
  const start = async () => {
    await pay();
    await sweep();
    await sweep();
  };
  return { ...f, runtime, subscriber, subscribe, pay, start, sweep, state, provider, rows, calls, items, quiet, periods: grants, subscriptions };
}

it('opens one saved-card page and grants only through period_paid without a return', async () => {
  const f = setup();
  const results = await Promise.all([f.subscribe(), f.subscribe()]);
  expect(f.pages).toHaveLength(1);
  expect(results).toContainEqual(expect.objectContaining({ status: 'redirect' }));
  for (const result of results) expect(['redirect', 'checking']).toContain(result.status);
  expect(f.state.saveCard).toBe(true);
  f.subscriptions.salesEnabled = false;
  f.payments.push({ ...row(now, 'd'), shown: 'declined' }, row(now, '1'));
  f.clock.ms += 5 * minute;
  await f.sweep();
  expect(f.periods.size).toBe(1);
  expect(f.grants.size).toBe(0);
  expect(await f.runtime.settle('first.1')).toMatchObject({ fulfilled: true });
  expect(f.calls).toEqual([item.description]);
  expect(await f.storage.subscribersByCustomer({ ...account, merchantAccount: 'other' }, 'c')).toEqual([]);
  expect(await f.storage.subscribersByCustomer(account, 'c')).toHaveLength(1);
});
it('stores a blocked result through deletion', async () => {
  const f = setup();
  f.state.erased = true;
  await f.pay();
  expect(f.grants.size + f.periods.size).toBe(0);
  expect((await f.runtime.settle('first.1'))?.fulfilled).toBe(false);
  await f.sweep();
  expect((await f.runtime.settle('first.1'))?.fulfilled).toBe(false);
  expect((await f.subscriber()).owed[0].kind).toBe('refund');
  expect((await f.storage.get('effect', 'period_paid:sim:test:1'))?.result).toBe('blocked');
  await f.runtime.requestErasure('buyer');
  await f.sweep();
  f.clock.ms += 3 * minute;
  await f.sweep();
  await f.sweep();
  expect(f.quiet.size).toBe(1);
  expect(f.calls).toEqual([item.description, 'cancel:r']);
  expect(f.periods.size).toBe(0);
});
it('competes on the subscriber when erasing before subscribe or between payment and activation', async () => {
  const f = setup();
  await f.runtime.requestErasure('buyer');
  expect(await f.subscribe()).toEqual({ status: 'unavailable' });
  await f.sweep();
  expect(f.quiet.size).toBe(1);
  const g = setup();
  await g.subscribe();
  g.payments.push(row(now, '1'));
  const commit = g.storage.commit.bind(g.storage);
  g.storage.commit = async (writes) => {
    const ok = await commit(writes);
    if (writes.some((w) => w.type === 'payment')) throw new Error('interrupted');
    return ok;
  };
  await expect(g.runtime.settle('first.1')).rejects.toThrow('interrupted');
  g.storage.commit = commit;
  await g.runtime.requestErasure('buyer');
  await g.sweep();
  expect(g.periods.size).toBe(0);
  expect(g.calls).toEqual([]);
  expect((await g.subscriber()).subscriptions[0].endedReason).toBe('erased');
});
it('ends a held first checkout, refuses fulfilment and allows another purchase', async () => {
  const f = setup();
  await f.subscribe();
  const wrong = row(now, '1');
  wrong.payment.amountMinor++;
  f.payments.push(wrong);
  await f.runtime.settle('first.1');
  f.clock.ms += 5 * minute;
  await f.sweep();
  const s = await f.subscriber();
  expect(s.subscriptions[0].endedReason).toBe('not_paid');
  expect(s.nextCheckAtMs).toBe(now + DAY);
  const hold = { paymentKey: 'sim:test:1', by: 'operator', note: 'verified' };
  expect((await f.runtime.resolveHold({ ...hold, action: 'fulfilled' })).ok).toBe(false);
  expect(await f.runtime.refunds.recordExternalRefund(hold.paymentKey, proof(501))).toMatchObject({ ok: true });
  expect(await f.runtime.subscribe({ ...input, orderId: 'second', page: {} })).toMatchObject({ status: 'redirect' });
});
it('closes an expired checkout and holds a later payment', async () => {
  const f = setup();
  await f.subscribe();
  f.clock.ms += 3 * HOUR;
  await f.sweep();
  f.payments.push(row(now, '1'));
  await f.runtime.settle('first.1');
  expect(await f.storage.openHolds(1)).toMatchObject([{ disposition: { hold: { reason: 'late' } } }]);
});
it('binds a lost answer once and confirms a lost cancel by read', async () => {
  const f = setup();
  const create = f.provider.createOrder;
  f.provider.createOrder = async (...args) => {
    await create(...args);
    return providerError('unknown_outcome', 'lost');
  };
  await f.start();
  expect((await f.subscriber()).subscriptions[0].order?.state).toBe('exists');
  f.rows.push(row());
  f.clock.ms = feb + HOUR;
  await f.sweep();
  expect(f.periods.size).toBe(2);
  expect(await f.runtime.requestCancel('buyer', 1, 'user', 'stop')).toBe(true);
  await f.sweep();
  f.clock.ms++;
  await f.sweep();
  expect((await f.subscriber()).subscriptions[0].order?.state).toBe('ended');
  expect(f.calls).toEqual([item.description, 'cancel:r']);
});
it('resolves a held renewal once and records superseded delivery with the completion', async () => {
  const f = setup();
  await f.start();
  const r = row();
  r.shown = 'declined';
  f.provider.getPayment = async () => providerOk(row());
  f.rows.push(r);
  f.clock.ms = feb + HOUR;
  await f.sweep();
  const request = {
    paymentKey: 'sim:test:2',
    action: 'fulfilled' as const,
    by: 'operator',
    note: 'accepted',
    override: 'evidence' as const,
    period: 1,
  };
  expect((await f.runtime.openHolds(2)).rows).toMatchObject([{ renewal: { period: 1, overrides: ['evidence'] } }]);
  expect((await f.runtime.resolveHold(request)).ok).toBe(true);
  expect((await f.runtime.openHolds(2)).rows).toEqual([]);
  expect((await f.runtime.resolveHold(request)).ok).toBe(false);
  f.state.last = 200;
  await f.sweep();
  expect((await f.subscriber()).owed[0].kind).toBe('superseded');
  expect((await f.runtime.openOwed(2)).rows).toMatchObject([{ kind: 'superseded', actions: ['resolveOwed'] }]);
  const effect = (await f.storage.get('effect', 'period_paid:sim:test:2'))!;
  expect(effect.result).toBe('superseded');
  expect(claimEffect({ ...effect, tries: 4, dueAtMs: now }, now, minute)?.writes[1].task).toMatchObject({
    kind: 'alert',
    alert: { checkoutId: null },
  });
});
it('never sends a create paused at the commit until its deadline', async () => {
  const f = setup();
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    const ok = await commit(writes);
    if (writes.some((r) => r.type === 'attempt' && r.operation === 'create_order' && r.version === 1)) f.clock.ms += minute;
    return ok;
  };
  await f.start();
  expect(f.calls).toEqual([]);
  expect((await f.subscriber()).subscriptions[0].order?.state).toBe('not_created');
});

type Scenario = 'purchase' | 'renewal' | 'cancel' | 'erase';

async function interrupted(scenario: Scenario, cuts: number[]) {
  const f = setup();
  if (scenario !== 'purchase') await f.start();
  if (scenario === 'renewal') {
    f.rows.push(row());
    f.clock.ms = feb + HOUR;
  }
  let commits = 0;
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes: readonly PaymentsRecord[]) => {
    const ok = await commit(writes);
    if (ok && cuts.includes(++commits)) throw new Error('interrupted');
    return ok;
  };
  try {
    if (scenario === 'purchase') await f.subscribe();
    if (scenario === 'erase') await f.runtime.requestErasure('buyer');
    if (scenario === 'cancel') await f.runtime.requestCancel('buyer', 1, 'user', 'done');
  } catch (e) {
    expect(String(e)).toContain('interrupted');
  }
  if (scenario === 'purchase') f.payments.push(row(now, '1'));
  for (let i = 0; i < 12; i++) {
    f.clock.ms += 6 * minute;
    await f.sweep();
    const s = await f.subscriber();
    const sub = s.subscriptions[0];
    const order = sub.order;
    if ((await f.storage.dueEffects(Infinity, 1)).length) continue;
    if (scenario === 'purchase' && order && ['exists', 'unresolved'].includes(order.state) && f.periods.size === 1) break;
    if (scenario === 'renewal' && f.periods.size === 2) break;
    if (scenario === 'cancel' || scenario === 'erase') {
      if (order?.state === 'ended' && (scenario === 'cancel' || f.quiet.size === 1)) break;
      if (order?.retryAtMs) f.clock.ms = order.retryAtMs;
    }
  }
  const s = await f.subscriber();
  const sub = s.subscriptions[0];
  const expected = scenario === 'renewal' ? 2 : 1;
  expect(sub.periods).toHaveLength(expected);
  expect(f.periods.size).toBe(expected);
  expect(s.nextCheckAtMs).not.toBeNull();
  if (scenario === 'cancel' || scenario === 'erase') {
    expect(sub.order?.state).toBe('ended');
    expect(f.calls).toEqual([item.description, 'cancel:r']);
    expect(f.quiet.size).toBe(scenario === 'erase' ? 1 : 0);
  } else {
    expect(f.calls.length).toBeLessThanOrEqual(1);
    expect(['exists', 'unresolved']).toContain(sub.order?.state);
  }
  return commits;
}

// A crash changes how many commits recovery needs. Discover the next cut points on that path.
it.each(['purchase', 'renewal', 'cancel', 'erase'] as const)(
  'recovers %s after up to three lost commit acknowledgements',
  async (scenario) => {
    async function explore(cuts: number[]) {
      const count = await interrupted(scenario, cuts);
      if (cuts.length === 3) return;
      for (let i = (cuts.at(-1) ?? 0) + 1; i <= count; i++) await explore([...cuts, i]);
    }
    await explore([]);
  },
  120000
);
it('rechecks an unknown item immediately, then admits one payment on overlapping scans', async () => {
  const f = setup();
  f.provider.createOrder = async () => providerError('unknown_outcome', 'lost');
  await f.start();
  f.clock.ms = feb - 1;
  f.items.push({ ...item });
  await f.sweep();
  expect((await f.subscriber()).subscriptions[0].order?.state).toBe('exists');
  const r = row();
  f.rows.push({ ...r, recurringItemIds: [] });
  f.clock.ms = feb + DAY;
  await f.sweep();
  expect(await f.storage.get('payment', 'sim:test:2')).toBeNull();
  f.rows[0] = r;
  f.clock.ms += 8 * DAY;
  await f.sweep();
  f.clock.ms += DAY;
  await f.sweep();
  expect(f.periods.size).toBe(2);
  expect((await f.subscriber()).subscriptions[0].periods).toHaveLength(2);
});
it('keeps watching after deletion and cancels a late item without granting its payment', async () => {
  const f = setup();
  f.provider.createOrder = async () => providerError('unknown_outcome', 'lost');
  await f.start();
  await f.runtime.requestErasure('buyer');
  f.clock.ms += 3 * minute;
  await f.sweep();
  expect(f.quiet.size).toBe(1);
  f.clock.ms = feb + 40 * DAY;
  await f.sweep();
  f.items.push({ ...item });
  f.clock.ms += DAY;
  f.rows.push(row(f.clock.ms));
  await f.sweep();
  await f.sweep();
  expect(f.quiet.size).toBe(1);
  expect(f.calls).toEqual(['cancel:r']);
  expect((await f.subscriber()).owed).toMatchObject([{ kind: 'refund' }]);
  expect(f.periods.size).toBe(1);
});
it('allows only one decision when a renewal and erasure compete', async () => {
  const f = setup();
  await f.start();
  f.rows.push(row());
  f.clock.ms = feb + HOUR;
  const lookup = f.provider.getPayment;
  f.provider.getPayment = async (pending) => {
    await f.runtime.requestErasure('buyer');
    return lookup(pending);
  };
  await f.sweep();
  await f.sweep();
  expect(f.periods.size).toBe(1);
  expect(await f.storage.get('payment', 'sim:test:2')).toMatchObject({ disposition: { hold: { reason: 'late' } } });
});
it('commits the stop and open page cancellation together', async () => {
  const f = setup();
  await f.subscribe();
  await f.runtime.requestCancel('buyer', 1, 'user', 'stop');
  expect(await f.storage.get('checkout', 'first.1')).toMatchObject({ closedReason: 'canceled' });
});
it('finds a 46-day-old charge in the older history pass and admits it just once', async () => {
  const f = setup();
  f.subscriptions.policy = { ...policy, endUnpaidAfterDays: 90 };
  await f.start();
  for (let i = 1; i <= 76; i++) {
    f.clock.ms = now + i * DAY;
    await f.sweep();
  }
  f.rows.push(row());
  for (let i = 77; i <= 120; i++) {
    f.clock.ms = now + i * DAY;
    await f.sweep();
  }
  expect(f.periods.size).toBe(2);
  expect((await f.subscriber()).subscriptions[0].periods).toHaveLength(2);
});
it('closes the refund obligation with its held renewal', async () => {
  const f = setup();
  await f.start();
  await f.runtime.requestCancel('buyer', 1, 'user', 'done');
  f.rows.push(row());
  f.clock.ms = feb + HOUR;
  await f.sweep();
  const refund = accepted(await f.runtime.refunds.recordExternalRefund('sim:test:2', proof()));
  expect(refund.state).toBe('proven');
  expect((await f.subscriber()).owed[0].resolution?.note).toBe(refund.id);
});

it('grants on return, leaving order creation for the sweep', async () => {
  const f = setup();
  await f.pay();
  expect(f.periods.size).toBe(1);
  expect(f.calls).toEqual([]);
  expect(await f.runtime.settle('first.1')).toMatchObject({ fulfilled: true });
  await f.sweep();
  expect(f.calls).toEqual([item.description]);
});

it('resumes the same page, checks the whole plan and discovers a payment on retry', async () => {
  const f = setup();
  const first = await f.subscribe();
  expect(await f.runtime.subscribe({ ...input, orderId: 'another', page: {} })).toEqual(first);
  expect(await f.runtime.subscribe({ ...input, plan: { ...input.plan, planId: 'changed' }, page: {} })).toEqual({ status: 'order_changed' });
  f.payments.push(row(now, '1'));
  expect(await f.subscribe()).toEqual({ status: 'already_subscribed' });
  expect(f.periods.size).toBe(1);
  expect(f.pages).toHaveLength(1);
});

it('finds payment just before cancellation and never creates an order', async () => {
  const f = setup();
  await f.subscribe();
  f.payments.push(row(now, '1'));
  expect(await f.runtime.requestCancel('buyer', 1, 'user', 'done')).toBe(true);
  await f.sweep();
  expect(f.periods.size).toBe(1);
  expect(f.calls).toEqual([]);
  expect(await f.storage.openHolds(1)).toEqual([]);
});

it('records attempts only for mutations', async () => {
  const f = setup();
  const operations: string[] = [];
  const commit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (writes) => {
    for (const w of writes) if (w.type === 'attempt' && w.version === 1) operations.push(w.operation);
    return commit(writes);
  };
  await f.start();
  f.rows.push(row());
  f.clock.ms = feb + HOUR;
  await f.sweep();
  expect(operations).toEqual(['open_page', 'create_order']);
});

it('retries operator decisions after a conflict', async () => {
  const f = setup();
  f.provider.createOrder = async () => providerError('invalid_request', 'fix required');
  f.state.erased = true;
  await f.start();
  const commit = f.storage.commit.bind(f.storage);
  let attempts = 0;
  f.storage.commit = async (writes) => ++attempts % 2 === 0 && commit(writes);
  expect(await f.runtime.retryOrder('buyer', item.description + '#create1')).toBe(true);
  // @ts-expect-error Only proof may settle money owed.
  expect(await f.runtime.resolveOwed('buyer', 'sim:test:1', 'refund', { by: 'admin', note: 'returned' })).toEqual({ ok: false, reason: 'unavailable' });
  const refund = accepted(await f.runtime.refunds.recordExternalRefund('sim:test:1', proof()));
  expect(refund.state).toBe('proven');
  expect((await f.subscriber()).owed[0].resolution?.note).toBe(refund.id);
});

it('never replaces a disabled or expired first page during resume', async () => {
  const f = setup();
  await f.subscribe();
  f.subscriptions.salesEnabled = false;
  expect(await f.subscribe()).toEqual({ status: 'unavailable' });
  f.subscriptions.salesEnabled = true;
  f.clock.ms += input.validForMs;
  expect(await f.runtime.subscribe({ ...input, orderId: 'different', page: {} })).toEqual({ status: 'checking' });
  expect(f.pages).toHaveLength(1);
});

it('retries a conflicting subscriber check on return', async () => {
  const f = setup();
  const commit = f.storage.commit.bind(f.storage);
  let conflict = true;
  f.storage.commit = async (writes) => {
    if (conflict && writes.some((w) => w.type === 'effect' && w.task.kind === 'period_paid')) {
      conflict = false;
      return false;
    }
    return commit(writes);
  };
  await f.pay();
  expect(f.periods.size).toBe(1);
});

it('resumes daily checks when a sweep finds money after an unpaid checkout ended', async () => {
  const f = setup();
  await f.subscribe();
  f.clock.ms += 3 * HOUR;
  await f.sweep();
  expect((await f.subscriber()).nextCheckAtMs).toBeNull();
  f.payments.push(row(now, '1'));
  f.clock.ms += DAY;
  await f.sweep();
  expect((await f.subscriber()).nextCheckAtMs).toBe(f.clock.ms + DAY);
});

it('stops the latest period on a refund effective before expiry but recorded during grace', async () => {
  const f = setup();
  await f.start();
  f.clock.ms = feb + HOUR;
  const effectiveAtMs = feb - 1;
  await f.runtime.refunds.recordExternalRefund('sim:test:1', { ...proof(), effectiveAtMs });
  const sub = (await f.subscriber()).subscriptions[0];
  expect(sub.stop?.atMs).toBe(f.clock.ms);
  expect(sub.entitledUntilMs).toBe(effectiveAtMs);
  await f.sweep();
  expect(f.calls).toContain('cancel:r');
});

it('closes a blocked grant without a recovery handler', async () => {
  const f = setup(false);
  f.state.erased = true;
  await f.start();
  const r = accepted(await f.runtime.refunds.recordExternalRefund('sim:test:1', proof()));
  expect(r.state).toBe('proven');
  expect((await f.subscriber()).owed[0].resolution?.note).toBe(r.id);
  expect(await f.storage.get('effect', 'reversed:' + r.id)).toBeNull();
});

it('keeps operator proof on a contradictory renewal through the next provider read', async () => {
  const f = setup(false);
  await f.start();
  f.rows.push(row());
  f.clock.ms = feb + HOUR;
  const read = f.provider.getPayment;
  f.provider.getPayment = async () => providerOk({ ...row(), shown: 'contradictory' });
  await f.sweep();
  const key = 'sim:test:2';
  expect(await f.storage.get('payment', key)).toMatchObject({ succeeded: false });
  expect(await f.runtime.refunds.recordExternalRefund(key, proof(501))).toEqual({ok:false,reason:'refused'});
  expect(accepted(await f.runtime.refunds.recordExternalRefund(key, proof())).state).toBe('proven');
  f.provider.getPayment = read;
  f.clock.ms += DAY;
  await f.sweep();
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 500, disposition: { hold: { resolution: { action: 'refunded' } } } });
});
