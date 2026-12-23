/**
 * The suite every PaymentsStorage adapter passes before an app uses it.
 *
 * First the storage's own contract, above all `commit`. Then the core's stories: what buyers, the
 * return page, webhooks, sweeps, cancels and workers can do at the same time, in every order their
 * steps can run in with up to three interruptions. Each story ends with a healthy provider and all work done, and then no payment
 * may be lost, fulfilled twice, or fulfilled without being a valid payment of the order.
 *
 * It takes the test runner's `describe` and `it`, so it has no runner dependency.
 */
import assert from 'node:assert/strict';
import { agreementStories } from './agreement-stories.js';
import { attentionStories } from './attention-stories.js';
import { deliveryStories } from './delivery-stories.js';
import { refundBoundaries } from './refund-boundaries.js';
import { reversalStories } from './reversal-stories.js';
import { subscriptions } from './subscription-stories.js';
import {
  initialBalance,
  claimEffect,
  completeEffect,
  failEffect,
  type Checkout,
  type Effect,
  type PaymentFact,
  type PaymentsRecord,
  type PendingPayment,
  type Scan,
  type Subscriber,
  type Subscription,
  type SubscriptionStorage,
} from '@nehorai/payments/core';
import { DAY, everyInterleaving, HOUR, MINUTE, toEnd, World, type Party } from './storage-world.js';

export interface StorageSuiteTarget {
  name: string;
  /** An empty storage, each time it is called. Called thousands of times, unless `sample` is set. */
  create: () => Promise<SubscriptionStorage> | SubscriptionStorage;
  /** For a real database: tell each story in this many random orders instead of all of them. */
  sample?: number;
  /** Per test, in milliseconds. Default 120 000. */
  timeoutMs?: number;
}

export interface StorageTestApi {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>, timeoutMs?: number) => void;
}

const T = 1_800_000_000_000;
const ACCOUNT = { provider: 'sim', merchantAccount: 'test' };
const PAYMENT = { paymentId: '7', amountMinor: 4900, currency: 'ILS', date: '2027-01-15T10:00:00', customerId: null, paymentMethodId: '3', documentId: null };

function checkout(id: string, over: Partial<Checkout> = {}): Checkout {
  const [orderId, sequence] = id.split('.') as [string, string];
  return {
    type: 'checkout',
    id,
    version: 1,
    account: ACCOUNT,
    reference: `app:${id}`,
    order: {
      id: orderId,
      kind: 'pack',
      subjectId: 'user',
      amountMinor: 4900,
      currency: 'ILS',
      latePayment: 'grant',
      details: { name: 'חבילה "100" \\ \n', nested: [{ a: null, b: [1.5, true, ''] }, []], empty: {} },
    },
    sequence: Number(sequence),
    page: { url: null, openedAtMs: T, expiresAtMs: T + HOUR },
    state: 'opening',
    closedReason: null,
    payments: [{ payment: PAYMENT, shown: 'unsure', shownAtMs: T, everSucceeded: false, decision: null }],
    winningPaymentId: null,
    customerIds: [null, '5'],
    lastReadAtMs: null,
    lastReadComplete: false,
    incompleteSinceMs: null,
    incompleteAlerted: false,
    nextCheckAtMs: null,
    createdAtMs: T,
    updatedAtMs: T,
    ...over,
  };
}
const effect = (id: string, over: Partial<Effect> = {}): Effect => ({
  type: 'effect',
  id,
  version: 1,
  task: { kind: 'alert', alert: { reason: 'payment_held', checkoutId: 'a.1', paymentId: '7', detail: '' } },
  dueAtMs: T,
  tries: 0,
  lastError: null,
  createdAtMs: T,
  doneAtMs: null,
  ...over,
});
const held = (id: string, heldAtMs: number, over: Partial<PaymentFact> = {}): PaymentFact => ({
  ...initialBalance(true),
  type: 'payment',
  id,
  version: 1,
  account: ACCOUNT,
  payment: PAYMENT,
  checkoutId: 'a.1',
  disposition: { status: 'held', hold: { reason: 'late', heldAtMs, resolution: null } },
  recordedAtMs: heldAtMs,
  ...over,
});
const subscription = (sequence: number, over: Partial<Subscription> = {}): Subscription => ({
  sequence,
  status: 'live',
  endedReason: null,
  plan: {
    planId: 'pro',
    item: { name: 'Pro', id: 'item-1' },
    amountMinor: 4900,
    currency: 'ILS',
    details: { name: 'מנוי "1"', nested: [[1, null, true], []], empty: {} },
  },
  firstCheckoutId: `sub-${sequence}.1`,
  customerId: 'c1',
  paymentMethodId: 'pm1',
  schedule: { anchorDay: 15, period1Start: '2027-01-15' },
  periods: [{ index: 0, paymentKey: 'sim:test:7', admittedAtMs: T }],
  paidEndMs: T + 30 * DAY,
  entitledUntilMs: T + 33 * DAY,
  order: {
    terms: {
      reference: `app:sub-${sequence}`,
      customerId: 'c1',
      paymentMethodId: 'pm1',
      amountMinor: 4900,
      currency: 'ILS',
      quantity: 1,
      dateStart: '2027-02-15',
    },
    state: 'exists',
    attemptKeys: [`create_order:u1:${sequence}:1`],
    recurringItemId: 'ri-1',
    status: 'active',
    providerStatus: 1,
    statusReadAtMs: T,
    termsMismatch: false,
    quietAfterMs: null,
    nextReadAtMs: T + DAY,
    retryAtMs: null,
  },
  stop: null,
  ...over,
});
const subscriber = (id: string, over: Partial<Subscriber> = {}): Subscriber => ({
  type: 'subscriber',
  id,
  version: 1,
  account: ACCOUNT,
  app: 'app',
  erasedAtMs: null,
  subscriptions: [subscription(1)],
  owed: [{ paymentKey: 'sim:test:9', kind: 'refund', reason: 'late', openedAtMs: T, resolution: null }],
  orderAlerts: ['order_missing:1'],
  nextCheckAtMs: null,
  ...over,
});
const scan = (id: string, over: Partial<Scan> = {}): Scan => ({
  type: 'scan',
  id,
  version: 1,
  account: ACCOUNT,
  startedAtMs: T,
  completeThroughMs: T - HOUR,
  historyCursorMs: T - DAY,
  nextHistoryAtMs: T + HOUR,
  incompleteSinceMs: null,
  nextCheckAtMs: T + MINUTE,
  ...over,
});
const pending = (id: string, over: Partial<PendingPayment> = {}): PendingPayment => ({
  type: 'pending',
  id,
  version: 1,
  account: ACCOUNT,
  customerId: 'c1',
  seen: { payment: PAYMENT, shown: 'unsure', shownAtMs: T, everSucceeded: false, decision: null },
  unattributedAlerted: false,
  recurringItemIds: ['ri-1', 'ri-2'],
  firstSeenAtMs: T,
  nextCheckAtMs: null,
  ...over,
});
const next = <R extends PaymentsRecord>(record: R, change: Partial<R> = {}): R => ({ ...record, ...change, version: record.version + 1 });
const ids = (records: Array<{ id: string }>) => records.map((record) => record.id);

export function runPaymentsStorageSuite(target: StorageSuiteTarget, { describe, it: define }: StorageTestApi): void {
  agreementStories(target, { describe, it: define });
  attentionStories(target, { describe, it: define });
  deliveryStories(target, { describe, it: define });
  refundBoundaries(target, { describe, it: define });
  reversalStories(target, { describe, it: define });
  subscriptions(target, { describe, it: define });
  const it = (name: string, fn: () => Promise<void>) => define(name, fn, target.timeoutMs ?? 120_000);
  const stored = async (...records: PaymentsRecord[]) => {
    const storage = await target.create();
    for (const record of records) assert.equal(await storage.commit([record]), true);
    return storage;
  };

  describe(`${target.name}: commit`, () => {
    it('gives back every record exactly as written, and null for one never written', async () => {
      const attempt = {
        type: 'attempt' as const,
        id: 'open_page:a.1',
        version: 1,
        account: ACCOUNT,
        operation: 'open_page',
        terms: { reference: 'app:a.1', amountMinor: 4900 },
        state: 'unknown' as const,
        providerIds: { customerId: '5' },
        error: { kind: 'unknown_outcome', message: 'timeout' },
        sentAtMs: T,
        answeredAtMs: null,
      };
      const records = [checkout('a.1'), attempt, held('sim:test:7', T), effect('fulfil:sim:test:7')];
      const storage = await target.create();
      assert.equal(await storage.commit(records), true);
      for (const record of records) assert.deepEqual(await storage.get(record.type, record.id), record);
      assert.equal(await storage.get('checkout', 'b.1'), null);
      assert.equal(await storage.get('payment', 'a.1'), null);
      assert.equal(await storage.latestCheckout('b'), null);
    });

    it('claims provider activity by version without adding queue work', async () => {
      const activity = { type: 'providerActivity' as const, id: 'sim:test', version: 1, lastSuccessAtMs: T, retryAtMs: null };
      const storage = await stored(activity);
      assert.deepEqual(await storage.get('providerActivity', activity.id), activity);
      const claim = { ...activity, version: 2, retryAtMs: T + DAY };
      assert.equal(await storage.commit([claim]), true);
      assert.equal(await storage.commit([claim]), false);
      assert.deepEqual(await storage.get('providerActivity', activity.id), claim);
      assert.deepEqual(await storage.dueCheckouts(T + DAY, 1), []);
      assert.deepEqual(await storage.dueEffects(T + DAY, 1), []);
    });

    it('a change replaces every field, whatever was there before', async () => {
      const other = { provider: 'sim2', merchantAccount: 'test2' };
      const payment = { paymentId: '8', amountMinor: 1, currency: 'USD', date: null, customerId: '5', paymentMethodId: null, documentId: '9' };
      const changed = checkout('a.1', {
        account: other,
        reference: 'app2:a.1',
        order: { id: 'a', kind: 'unlock', subjectId: 'other', amountMinor: 1_234_567_891, currency: 'USD', latePayment: 'hold', details: { b: 2 } },
        page: { url: 'https://pay.example/?a=1&b=%20', openedAtMs: T + 1, expiresAtMs: T + DAY },
        state: 'paid',
        payments: [{ payment, shown: 'succeeded', shownAtMs: T + 2, everSucceeded: true, decision: 'fulfilled' }],
        winningPaymentId: '8',
        customerIds: ['5'],
        lastReadAtMs: T + 2,
        lastReadComplete: true,
        incompleteSinceMs: T + 3,
        incompleteAlerted: true,
        nextCheckAtMs: T + 4,
        createdAtMs: T + 5,
        updatedAtMs: T + 6,
      });
      const open = held('sim:test:7', T);
      const resolved = held('sim:test:7', T + 1, {
        account: other,
        payment,
        checkoutId: null,
        disposition: { status: 'held', hold: { reason: 'duplicate', heldAtMs: T + 1, resolution: { action: 'refunded', by: 'admin', note: 'n', atMs: T + 2 } } },
      });
      const waiting = effect('alert:x');
      const done = effect('alert:x', { dueAtMs: null, tries: 3, lastError: 'down', doneAtMs: T + 1, createdAtMs: T + 1 });
      const storage = await stored(checkout('a.1'), open, waiting);
      // There and back again: a field that only ever grows or is only set once shows on the way back.
      const writes: PaymentsRecord[] = [changed, checkout('a.1'), resolved, open, done, waiting];
      for (const record of writes) {
        const version = (await storage.get(record.type, record.id))!.version + 1;
        assert.equal(await storage.commit([{ ...record, version }]), true);
        assert.deepEqual(await storage.get(record.type, record.id), { ...record, version });
      }
    });

    it('keeps every kind of effect', async () => {
      const reasons = ['payment_held', 'payment_recorded_elsewhere', 'listing_incomplete', 'provider_rejected', 'wrong_page', 'effect_failing'] as const;
      const { order } = checkout('a.1');
      const effects = [
        ...reasons.map((reason) => effect(`alert:${reason}`, { task: { kind: 'alert', alert: { reason, checkoutId: null, paymentId: null, detail: 'x' } } })),
        effect('fulfil:x', { task: { kind: 'fulfil', checkoutId: 'a.1', order, account: ACCOUNT, payment: PAYMENT } }),
        effect('close:x', { task: { kind: 'close', checkoutId: 'a.1', order, reason: 'unpaid' } }),
      ];
      const storage = await target.create();
      assert.equal(await storage.commit(effects), true);
      for (const record of effects) assert.deepEqual(await storage.get('effect', record.id), record);
      assert.equal((await storage.dueEffects(T, 100)).length, effects.length);
    });

    it('takes ids as they are: case, spaces, accents and wildcards make different records', async () => {
      const idsApart = ['sim:test:ab', 'sim:test:Ab', 'sim:test:ab ', 'sim:test:a_', 'sim:test:a%', 'sim:test:a/b', 'sim:test:\u00e9', 'sim:test:e\u0301', 'sim:test:07', 'sim:test:7'];
      const storage = await stored(...idsApart.map((id) => held(id, T)));
      for (const id of idsApart) assert.equal((await storage.get('payment', id))?.id, id);
      assert.equal((await storage.openHolds(100)).length, idsApart.length);
      const orders = await stored(checkout('Ab.1'), checkout('ab.2'));
      assert.equal((await orders.latestCheckout('Ab'))!.id, 'Ab.1');
    });

    it('keeps its own copy: changing a record in memory changes nothing stored', async () => {
      const record = checkout('a.1');
      const storage = await stored(record);
      record.order.details.credits = 1;
      const read = (await storage.get('checkout', 'a.1'))!;
      read.state = 'paid';
      read.payments.pop();
      assert.deepEqual(await storage.get('checkout', 'a.1'), checkout('a.1'));
    });

    it('creates a record once, and changes it only from the version it was read at', async () => {
      const first = checkout('a.1');
      const storage = await stored(first);
      assert.equal(await storage.commit([first]), false);
      const second = next(first, { state: 'open' });
      assert.equal(await storage.commit([second]), true);
      assert.equal(await storage.commit([second]), false);
      assert.equal(await storage.commit([{ ...first, version: 4 }]), false);
      assert.deepEqual(await storage.get('checkout', 'a.1'), second);
      assert.equal(await storage.commit([checkout('b.1', { version: 2 })]), false);
      assert.equal(await storage.get('checkout', 'b.1'), null);
    });

    it('writes all records or none, wherever the conflict is', async () => {
      const taken = held('sim:test:7', T);
      for (const order of [0, 1, 2]) {
        const a = checkout('a.1');
        const storage = await stored(a, taken);
        const writes: PaymentsRecord[] = [next(a, { state: 'paid' }), effect('fulfil:sim:test:7')];
        writes.splice(order, 0, { ...taken, checkoutId: 'b.1' });
        assert.equal(await storage.commit(writes), false);
        assert.deepEqual(await storage.get('checkout', 'a.1'), a);
        assert.deepEqual(await storage.get('payment', taken.id), taken);
        assert.equal(await storage.get('effect', 'fulfil:sim:test:7'), null);
        assert.deepEqual(await storage.dueEffects(T, 10), []);
      }
    });

    it('lets exactly one of many concurrent writers win, for a new record and for a change', async () => {
      const storage = await target.create();
      const writers = Array.from({ length: 10 }, (_, i) => `w${i}`);
      const created = await Promise.all(writers.map((w) => storage.commit([checkout('a.1', { winningPaymentId: w }), effect(w)])));
      const changed = await Promise.all(writers.map(async (w) => storage.commit([next((await storage.get('checkout', 'a.1'))!, { winningPaymentId: w }), effect(`c${w}`)])));
      for (const [results, prefix] of [[created, ''], [changed, 'c']] as const) {
        const winners = writers.filter((_, i) => results[i]);
        assert.equal(winners.length, 1, `${winners.length} writers won`);
        for (const w of writers) assert.equal((await storage.get('effect', `${prefix}${w}`)) !== null, winners.includes(w));
      }
      assert.equal((await storage.get('checkout', 'a.1'))!.version, 2);
    });

    it('does not deadlock on commits that name the same records in opposite orders', async () => {
      const [a, b] = [checkout('a.1'), checkout('b.1')];
      const storage = await stored(a, b);
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => storage.commit(i % 2 === 0 ? [next(a), next(b)] : [next(b), next(a)]))
      );
      assert.equal(results.filter(Boolean).length, 1);
    });
  });

  it('indexes provider evidence and open reads by account, order and age', async () => {
    const account = ACCOUNT;
    const other = { ...account, merchantAccount: 'elsewhere' };
    const event = { type: 'providerEvent', version: 1, id: 'e', account, orderId: 'O', captureId: 'C',
      source: 'read', kind: 'refund', eventType: 'refund', receivedAtMs: T } as const;
    const mark = { type: 'readMark', version: 1, id: 'r', account, orderId: 'O', checkoutId: 'a.1', openedAtMs: T } as const;
    const db = await stored(event, mark, { ...event, id: 'new', account: other, receivedAtMs: T + 1 });
    assert.deepEqual(ids(await db.unhandledEvents()), ['new', 'e']);
    assert.deepEqual(await db.eventsForOrder(account, 'O'), [event]);
    assert.deepEqual(await db.eventsForOrder(account, 'X', 'C'), [event]);
    assert.deepEqual(await db.openReadMarks(other, 'O'), []);
    assert.deepEqual(await db.openReadMarks(account, 'O'), [mark]);
    assert.deepEqual(await db.staleReadMarks(T - 1), []);
    assert.deepEqual(await db.staleReadMarks(T), [mark]);
    const handled = { ...event, version: 2, handled: { by: 'owner', note: 'checked', atMs: T } };
    assert.ok(await db.commit([handled, { ...mark, version: 2, closedAtMs: T }]));
    assert.deepEqual(ids(await db.unhandledEvents()), ['new']);
    assert.deepEqual(await db.eventsForOrder(account, 'O', 'C'), [handled]);
    assert.deepEqual(await db.openReadMarks(account, 'O'), []);
    assert.deepEqual(await db.staleReadMarks(T), []);
  });

  describe(`${target.name}: queries`, () => {
    it('finds an order\'s latest checkout by number, not by text', async () => {
      const storage = await stored(checkout('a.2'), checkout('a.10'), checkout('a.9'), checkout('ab.11'));
      assert.equal((await storage.latestCheckout('a'))!.id, 'a.10');
    });

    it('lists due checkouts, longest due first, up to the limit', async () => {
      const late = checkout('b.1', { nextCheckAtMs: T - 5 });
      const storage = await stored(checkout('a.1', { nextCheckAtMs: T }), late, checkout('c.1', { nextCheckAtMs: T + 1 }), checkout('d.1'));
      assert.deepEqual(ids(await storage.dueCheckouts(T, 10)), ['b.1', 'a.1']);
      assert.deepEqual(await storage.dueCheckouts(T, 1), [late]);
      const paid = next(late, { state: 'paid', nextCheckAtMs: T + 6 * DAY });
      await storage.commit([paid]);
      assert.deepEqual(ids(await storage.dueCheckouts(T + 6 * DAY - 1, 10)), ['a.1', 'c.1']);
      assert.deepEqual(ids(await storage.dueCheckouts(T + 6 * DAY, 10)), ['a.1', 'c.1', 'b.1']);
      await storage.commit([next(paid, { nextCheckAtMs: null })]);
      assert.deepEqual(ids(await storage.dueCheckouts(T + 1, 10)), ['a.1', 'c.1']);
    });

    it('lists due effects, longest due first, up to the limit, until they are done', async () => {
      const late = effect('b', { dueAtMs: T - 5 });
      const storage = await stored(effect('a'), late, effect('c', { dueAtMs: T + 1 }), effect('d', { dueAtMs: null, doneAtMs: T }));
      assert.deepEqual(ids(await storage.dueEffects(T, 10)), ['b', 'a']);
      assert.deepEqual(await storage.dueEffects(T, 1), [late]);
      const claim = claimEffect(late, T, MINUTE)!;
      await storage.commit(claim.writes);
      assert.deepEqual(ids(await storage.dueEffects(T, 10)), ['a']);
      const failed = failEffect(claim.effect, 'down', T);
      await storage.commit([failed]);
      assert.deepEqual(ids(await storage.dueEffects(failed.dueAtMs!, 10)), ['a', 'c', 'b']);
      await storage.commit([completeEffect(failed, T)]);
      assert.deepEqual(ids(await storage.dueEffects(T + DAY, 10)), ['a', 'c']);
    });

    it('lists subscribers by oldest open obligation and removes the last resolved one', async () => {
      const entry = subscriber('a').owed[0];
      const done = { ...entry, resolution: { by: 'op', note: 'handled', atMs: T } };
      const a = subscriber('a', { erasedAtMs: T, owed: [{ ...entry, openedAtMs: T + 1 }, { ...entry, paymentKey: 'other', openedAtMs: T - 1 }] });
      const b = subscriber('b');
      const db = await stored(b, a, subscriber('c', { owed: [done] }), subscriber('d', { owed: [] }));
      assert.deepEqual(await db.subscribersWithOpenOwed(0), []);
      assert.deepEqual(await db.subscribersWithOpenOwed(1), [a]);
      assert.deepEqual(await db.subscribersWithOpenOwed(5), [a, b]);
      const changed = next(a, { owed: [a.owed[0], { ...a.owed[1], resolution: done.resolution }] });
      assert(await db.commit([changed]));
      assert.deepEqual(await db.subscribersWithOpenOwed(5), [b, changed]);
      assert(await db.commit([next(changed, { owed: [done] })]));
      assert.deepEqual(await db.subscribersWithOpenOwed(5), [b]);
    });

    it('lists holds nobody resolved, longest held first', async () => {
      const first = held('sim:test:1', T - 5);
      const fulfilled = held('sim:test:3', T, { disposition: { status: 'fulfilled' } });
      const storage = await stored(held('sim:test:2', T), first, fulfilled);
      assert.deepEqual(ids(await storage.openHolds(10)), ['sim:test:1', 'sim:test:2']);
      assert.deepEqual(await storage.openHolds(1), [first]);
      const resolution = { action: 'refunded' as const, by: 'admin', note: '', atMs: T };
      await storage.commit([next(first, { disposition: { status: 'held', hold: { reason: 'late', heldAtMs: T - 5, resolution } } })]);
      assert.deepEqual(ids(await storage.openHolds(10)), ['sim:test:2']);
    });
  });

  describe(`${target.name}: subscriptions`, () => {
    it('round-trips subscriber, scan and pending with nulls and nested data, without leaking derived fields', async () => {
      const subRecord = subscriber('u1', {
        subscriptions: [
          subscription(1),
          subscription(2, {
            status: 'ended',
            endedReason: 'stopped',
            customerId: null,
            paymentMethodId: null,
            schedule: null,
            periods: [],
            paidEndMs: null,
            entitledUntilMs: null,
            order: null,
            stop: { by: 'user', reason: 'done', atMs: T + 5 },
          }),
        ],
        owed: [
          { paymentKey: 'sim:test:9', kind: 'refund', reason: 'late', openedAtMs: T, resolution: null },
          { paymentKey: 'sim:test:10', kind: 'late_grant', reason: 'ok', openedAtMs: T, resolution: { by: 'admin', note: 'handled', atMs: T + 1 } },
        ],
        nextCheckAtMs: T + HOUR,
      });
      const scanNull = scan('sim:test');
      const scanIncomplete = scan('sim:live', {
        account: { provider: 'sim', merchantAccount: 'live' },
        incompleteSinceMs: T - MINUTE,
      });
      const pendingDue = pending('sim:test:p1', { nextCheckAtMs: T + MINUTE });
      const pendingDone = pending('sim:test:p2', {
        seen: {
          payment: { paymentId: 'p2', amountMinor: 4900, currency: 'ILS', date: null, customerId: 'c1', paymentMethodId: null, documentId: 'doc-2' },
          shown: 'succeeded',
          shownAtMs: T + 2,
          everSucceeded: true,
          decision: 'fulfilled',
        },
        unattributedAlerted: true,
        recurringItemIds: [],
        nextCheckAtMs: null,
      });
      const records: PaymentsRecord[] = [subRecord, scanNull, scanIncomplete, pendingDue, pendingDone];
      const storage = await target.create();
      assert.equal(await storage.commit(records), true);
      for (const record of records) assert.deepEqual(await storage.get(record.type, record.id), record);
      assert.equal(await storage.get('subscriber', 'missing'), null);
      assert.equal(await storage.get('scan', 'missing'), null);
      assert.equal(await storage.get('pending', 'missing'), null);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c1'), [subRecord]);
      assert.deepEqual(await storage.dueSubscribers(T + HOUR, 10), [subRecord]);
      assert.deepEqual(await storage.duePending(T + MINUTE, 10), [pendingDue]);
      assert.deepEqual(await storage.undecidedPending(ACCOUNT, 'c1'), [pendingDue]);
      assert.deepEqual(await storage.undecidedPending(ACCOUNT, 'other'), []);
      assert.deepEqual(await storage.undecidedPending({ ...ACCOUNT, merchantAccount: 'other' }, 'c1'), []);
      // Deciding the renewal removes it from the query.
      const decided = next(pendingDue, { nextCheckAtMs: null });
      assert.equal(await storage.commit([decided]), true);
      assert.deepEqual(await storage.undecidedPending(ACCOUNT, 'c1'), []);
    });

    it('enforces optimistic versioning on subscriber, scan and pending', async () => {
      const s1 = subscriber('u1', { nextCheckAtMs: T });
      const sc1 = scan('sim:test');
      const p1 = pending('sim:test:p1', { nextCheckAtMs: T });
      const storage = await stored(s1, sc1, p1);
      for (const first of [s1, sc1, p1] as const) {
        assert.equal(await storage.commit([first]), false);
        const updated = next(first);
        assert.equal(await storage.commit([updated]), true);
        assert.equal(await storage.commit([updated]), false);
        assert.equal(await storage.commit([{ ...first, version: 4 }]), false);
        assert.deepEqual(await storage.get(first.type, first.id), updated);
      }
      assert.equal(await storage.commit([subscriber('u2', { version: 2 })]), false);
      assert.equal(await storage.commit([scan('sim:other', { version: 2 })]), false);
      assert.equal(await storage.commit([pending('sim:test:p2', { version: 2 })]), false);
      assert.equal(await storage.get('subscriber', 'u2'), null);
      assert.equal(await storage.get('scan', 'sim:other'), null);
      assert.equal(await storage.get('pending', 'sim:test:p2'), null);
    });

    it('rejects a mixed subscription and checkout commit as a whole on conflict', async () => {
      const existingScan = scan('sim:test');
      for (const conflictAt of [0, 2, 4]) {
        const sub = subscriber('u1', { nextCheckAtMs: T });
        const chk = checkout('a.1');
        const storage = await stored(existingScan, sub, chk);
        const writes: PaymentsRecord[] = [
          next(sub, { erasedAtMs: T + 1, nextCheckAtMs: T - 1 }),
          pending('sim:test:p1', { nextCheckAtMs: T }),
          next(chk, { state: 'paid' }),
          effect('period_paid:u1:1:0'),
        ];
        // Duplicate version 1 for an existing scan forces a conflict at each slot.
        writes.splice(conflictAt, 0, existingScan);
        assert.equal(await storage.commit(writes), false);
        assert.deepEqual(await storage.get('scan', existingScan.id), existingScan);
        assert.deepEqual(await storage.get('subscriber', 'u1'), sub);
        assert.deepEqual(await storage.get('checkout', 'a.1'), chk);
        assert.equal(await storage.get('pending', 'sim:test:p1'), null);
        assert.equal(await storage.get('effect', 'period_paid:u1:1:0'), null);
        assert.deepEqual(await storage.duePending(T + DAY, 10), []);
        assert.deepEqual(await storage.dueEffects(T + DAY, 10), []);
      }
    });

    it('lists due subscribers oldest first with id tie-break, limit, and never null', async () => {
      const early = subscriber('s:early', { nextCheckAtMs: T - 5 });
      const tieB = subscriber('s:b', { nextCheckAtMs: T });
      const tieA = subscriber('s:a', { nextCheckAtMs: T });
      const later = subscriber('s:later', { nextCheckAtMs: T + 1 });
      const none = subscriber('s:none', { nextCheckAtMs: null });
      const storage = await stored(tieB, later, none, early, tieA);

      assert.deepEqual(ids(await storage.dueSubscribers(T, 10)), ['s:early', 's:a', 's:b']);
      assert.deepEqual(ids(await storage.dueSubscribers(T, 2)), ['s:early', 's:a']);
      assert.deepEqual(await storage.dueSubscribers(T, 1), [early]);
      assert.deepEqual(await storage.dueSubscribers(T, 0), []);
      assert.deepEqual(ids(await storage.dueSubscribers(T + DAY, 10)), ['s:early', 's:a', 's:b', 's:later']);

      await storage.commit([next(early, { nextCheckAtMs: null }), next(none, { nextCheckAtMs: T - 1 })]);
      assert.deepEqual(ids(await storage.dueSubscribers(T + DAY, 10)), ['s:none', 's:a', 's:b', 's:later']);
    });

    it('lists due pending payments oldest first with id tie-break, limit, and never null', async () => {
      const early = pending('sim:test:early', { nextCheckAtMs: T - 5 });
      const tieB = pending('sim:test:b', { nextCheckAtMs: T });
      const tieA = pending('sim:test:a', { nextCheckAtMs: T });
      const later = pending('sim:test:later', { nextCheckAtMs: T + 1 });
      const none = pending('sim:test:none', { nextCheckAtMs: null });
      const storage = await stored(tieB, later, none, early, tieA);

      assert.deepEqual(ids(await storage.duePending(T, 10)), ['sim:test:early', 'sim:test:a', 'sim:test:b']);
      assert.deepEqual(ids(await storage.duePending(T, 2)), ['sim:test:early', 'sim:test:a']);
      assert.deepEqual(await storage.duePending(T, 1), [early]);
      assert.deepEqual(await storage.duePending(T, 0), []);
      assert.deepEqual(ids(await storage.duePending(T + DAY, 10)), ['sim:test:early', 'sim:test:a', 'sim:test:b', 'sim:test:later']);

      await storage.commit([next(early, { nextCheckAtMs: null }), next(none, { nextCheckAtMs: T - 1 })]);
      assert.deepEqual(ids(await storage.duePending(T + DAY, 10)), ['sim:test:none', 'sim:test:a', 'sim:test:b', 'sim:test:later']);
    });

    it('finds subscribers by customer across accounts and multiple subscriptions', async () => {
      const otherMerchant = { provider: 'sim', merchantAccount: 'live' };
      const otherProvider = { provider: 'other', merchantAccount: 'test' };
      const multi = subscriber('u1', {
        account: ACCOUNT,
        subscriptions: [
          subscription(1, { customerId: 'c1' }),
          subscription(2, { customerId: null }),
          subscription(3, { customerId: 'c2' }),
          subscription(4, { customerId: 'c1' }),
        ],
      });
      const shared = subscriber('u2', { account: ACCOUNT, subscriptions: [subscription(1, { customerId: 'c1' })] });
      const noCustomer = subscriber('u3', { account: ACCOUNT, subscriptions: [subscription(1, { customerId: null })] });
      const empty = subscriber('u4', { account: ACCOUNT, subscriptions: [] });
      const liveAcc = subscriber('u5', { account: otherMerchant, subscriptions: [subscription(1, { customerId: 'c1' })] });
      const otherProv = subscriber('u6', { account: otherProvider, subscriptions: [subscription(1, { customerId: 'c1' })] });
      const storage = await stored(multi, shared, noCustomer, empty, liveAcc, otherProv);

      const byId = (list: Subscriber[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      assert.deepEqual(byId(await storage.subscribersByCustomer(ACCOUNT, 'c1')), [multi, shared]);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c2'), [multi]);
      assert.deepEqual(await storage.subscribersByCustomer(otherMerchant, 'c1'), [liveAcc]);
      assert.deepEqual(await storage.subscribersByCustomer(otherProvider, 'c1'), [otherProv]);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'missing'), []);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'C1'), []);

      // Updating subscriptions updates the derived index in the same commit.
      const updated = next(multi, {
        subscriptions: [subscription(1, { customerId: 'c1' }), subscription(3, { customerId: 'c3' })],
      });
      assert.equal(await storage.commit([updated]), true);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c2'), []);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c3'), [updated]);
      assert.deepEqual(byId(await storage.subscribersByCustomer(ACCOUNT, 'c1')), [updated, shared]);
    });

    it('finds a subscriber by the account of each subscription, not only by the one they first bought with', async () => {
      const paypal = { provider: 'paypal', merchantAccount: 'm' };
      // An older subscription names no account: it was made with the subscriber's own.
      const both = subscriber('u7', {
        account: ACCOUNT,
        subscriptions: [subscription(1, { customerId: 'c7' }), subscription(2, { customerId: 'p7', account: paypal })],
      });
      const reversed = subscriber('u8', {
        account: paypal,
        subscriptions: [subscription(1, { customerId: 'p8' }), subscription(2, { customerId: 'c8', account: ACCOUNT })],
      });
      const storage = await stored(both, reversed);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c7'), [both]);
      assert.deepEqual(await storage.subscribersByCustomer(paypal, 'p7'), [both]);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'c8'), [reversed]);
      assert.deepEqual(await storage.subscribersByCustomer(paypal, 'p8'), [reversed]);
      // The customer and the account must belong to the same subscription.
      assert.deepEqual(await storage.subscribersByCustomer(paypal, 'c7'), []);
      assert.deepEqual(await storage.subscribersByCustomer(ACCOUNT, 'p7'), []);
    });
  });

  describe(`${target.name}: payments in every interleaving`, () => {
    /**
     * `begin` brings the world to where the parties start. The orders it may end in are the
     * stories' own; that nothing is lost or fulfilled twice is checked for all of them.
     */
    const story = (name: string, begin: (world: World) => Promise<Party[]>, expected: (world: World) => void | Promise<void> = () => {}) =>
      it(name, async () => {
        await everyInterleaving(async () => {
          const world = new World(await target.create());
          const parties = await begin(world);
          const check = async () => {
            await world.finish();
            assert.deepEqual(await world.problems(), []);
            await expected(world);
          };
          return { parties, check };
        }, target.sample);
      });
    const bought = async (world: World, id = 'a', latePayment: 'grant' | 'hold' = 'grant') => {
      await toEnd(world.buy(world.order(id, { latePayment })));
      assert.ok(world.links.has(`${id}.1`), 'the buyer got no link');
      return `${id}.1`;
    };
    /** Advance to when the sweep may close the checkout as unpaid. */
    const toClosing = async (world: World, id: string) => {
      world.nowMs = (await world.storage.get('checkout', id))!.page.expiresAtMs + HOUR - MINUTE;
      await toEnd(world.lookup(id));
      world.nowMs += MINUTE;
    };
    const step = async function* (act: () => void): Party {
      act();
    };
    const fulfilledBy = (world: World) => [...world.fulfilled.values()].map((f) => f.paymentId).sort();

    story(
      'return page, webhook and sweep find one payment: it fulfils the order once',
      async (world) => {
        const id = await bought(world);
        world.makePayment('1', id);
        world.nowMs += 5 * MINUTE;
        return [world.lookup(id), world.lookup(id), world.sweep()];
      },
      (world) => assert.deepEqual(fulfilledBy(world), ['1'])
    );

    story(
      'the buyer pays twice while two lookups run: one payment fulfils, one is held',
      async (world) => {
        const id = await bought(world);
        return [step(() => world.makePayment('1', id)), step(() => world.makePayment('2', id)), world.lookup(id), world.lookup(id)];
      },
      (world) => assert.equal(world.fulfilled.size, 1)
    );

    story(
      'a complete, a partial and a failed listing overlap: the payment still fulfils the order',
      async (world) => {
        const id = await bought(world);
        world.makePayment('0', id, { succeeded: false });
        world.makePayment('1', id);
        return [world.lookup(id), world.lookup(id, 'partial'), world.lookup(id, 'unreadable')];
      },
      (world) => assert.deepEqual(fulfilledBy(world), ['1'])
    );

    story(
      'the buyer pays while the order is canceled: it is fulfilled or held, never both',
      async (world) => {
        const id = await bought(world);
        return [step(() => world.makePayment('1', id)), world.cancel('a'), world.lookup(id), world.lookup(id, 'partial')];
      },
      (world) => assert.equal(world.orders.get('a') === 'fulfilled', world.fulfilled.size === 1)
    );

    story(
      'cancel, sweep and return page with a payment of another amount: nothing is fulfilled',
      async (world) => {
        const id = await bought(world);
        world.makePayment('1', id, { amountMinor: 100 });
        world.nowMs += 5 * MINUTE;
        return [world.cancel('a'), world.sweep(), world.lookup(id)];
      },
      (world) => assert.equal(world.fulfilled.size, 0)
    );

    for (const late of ['grant', 'hold'] as const) {
      story(
        `a payment becomes visible as the sweep closes the order (${late}), with its effects running`,
        async (world) => {
          const id = await bought(world, 'a', late);
          await toClosing(world, id);
          return [step(() => world.makePayment('1', id)), world.sweep(), world.lookup(id), world.worker()];
        },
        (world) => {
          if (late === 'grant') assert.deepEqual(fulfilledBy(world), ['1']);
        }
      );
    }

    story(
      'two payments become visible after the order closed, in overlapping lookups: at most one fulfils',
      async (world) => {
        const id = await bought(world);
        await toClosing(world, id);
        await toEnd(world.sweep());
        return [step(() => world.makePayment('1', id)), step(() => world.makePayment('2', id)), world.lookup(id), world.lookup(id)];
      },
      (world) => assert.ok(world.fulfilled.size <= 1)
    );

    story('two requests open the same order: the buyer never has two payable pages', async (world) => {
      const order = world.order('a');
      return [world.buy(order), world.buy(order)];
    });

    story('a page is opened while it is canceled and swept, and its answer is late', async (world) => {
      const buying = world.buy(world.order('a'));
      // Read and record the checkout; the provider's answer is still on its way.
      await buying.next();
      await buying.next();
      world.nowMs += 5 * MINUTE;
      return [buying, world.cancel('a'), world.sweep()];
    });

    story(
      'the buyer comes back to an expired page while its payment becomes visible: there is no second link',
      async (world) => {
        const id = await bought(world);
        world.nowMs += HOUR + MINUTE;
        return [step(() => world.makePayment('1', id)), world.buy(world.order('a')), world.lookup(id), world.lookup(id, 'unreadable')];
      },
      (world) => assert.deepEqual(fulfilledBy(world), ['1'])
    );

    story(
      'one payment is listed under two orders, one of them with a payment of its own: none is lost or counted twice',
      async (world) => {
        const [a, b] = [await bought(world, 'a'), await bought(world, 'b')];
        world.makePayment('1', [a, b]);
        world.makePayment('2', b);
        return [world.lookup(a), world.lookup(b), world.lookup(b)];
      },
      (world) => {
        assert.ok(fulfilledBy(world).includes('1'));
        assert.ok([...world.alerts.values()].some((alert) => alert.reason === 'payment_recorded_elsewhere'));
      }
    );

    story(
      'workers race, and one dies after fulfilling: the order is fulfilled under one key',
      async (world) => {
        const id = await bought(world);
        world.makePayment('1', id);
        await toEnd(world.lookup(id));
        return [world.worker(true), world.worker(), world.worker()];
      },
      (world) => assert.deepEqual(fulfilledBy(world), ['1'])
    );

    it('real concurrency: lookups, sweeps, cancels and workers all at once', async () => {
      for (let round = 0; round < 5; round++) {
        const world = new World(await target.create());
        const id = await bought(world);
        world.makePayment('1', id);
        world.makePayment('2', id);
        world.nowMs += 5 * MINUTE;
        await Promise.all([world.lookup(id), world.lookup(id), world.sweep(), world.sweep(), world.cancel('a'), world.worker(), world.worker()].map(toEnd));
        await world.finish();
        assert.deepEqual(await world.problems(), []);
      }
    });
  });

  for (const answer of ['lost', 'refused'] as const) {
    describe(`${target.name}: a page the provider never gave (${answer})`, () => {
      it('gives the buyer no link and releases the order', async () => {
        const world = new World(await target.create());
        await toEnd(world.buy(world.order('a'), answer));
        assert.equal(world.links.size, 0);
        await world.finish();
        assert.deepEqual(await world.problems(), []);
        assert.equal(world.orders.get('a'), 'closed');
      });
    });
  }
}
