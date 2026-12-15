/**
 * Conformance and real-concurrency tests against the Firestore emulator.
 *
 * Run with `pnpm test:emulator` (requires Java + firebase-tools). Skipped when
 * FIRESTORE_EMULATOR_HOST is unset so `pnpm test` stays hermetic.
 */
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initialBalance } from '@nehorai/payments/core';
import type { Checkout, Effect, PaymentFact, PaymentsRecord, PendingPayment, Scan, Subscriber } from '@nehorai/payments/core';
import { runPaymentsStorageSuite } from '@nehorai/payments-conformance/storage';
import { createFirestorePaymentsStorage } from '../src/index.js';
import { encodeDocId } from '../src/doc-id.js';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const T = 1_800_000_000_000;
const ACCOUNT = { provider: 'sim', merchantAccount: 'test' };
const PAYMENT = {
  paymentId: '7',
  amountMinor: 4900,
  currency: 'ILS',
  date: '2027-01-15T10:00:00',
  customerId: 'c1',
  paymentMethodId: 'pm1',
  documentId: null,
};

function makeCheckout(id: string, over: Partial<Checkout> = {}): Checkout {
  const [orderId, seq] = id.split('.') as [string, string];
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
      details: { credits: 100 },
    },
    sequence: Number(seq),
    page: { url: null, openedAtMs: T, expiresAtMs: T + 3_600_000 },
    state: 'opening',
    closedReason: null,
    payments: [],
    winningPaymentId: null,
    customerIds: [],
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

function makeEffect(id: string, over: Partial<Effect> = {}): Effect {
  return {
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
  };
}

function makeHold(id: string, heldAtMs: number, over: Partial<PaymentFact> = {}): PaymentFact {
  return {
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
  };
}

/**
 * Production Firestore reports an expired contended transaction as "transaction has expired",
 * which the SDK retries automatically. The emulator reports the same lock-acquire timeout as
 * "Transaction is invalid or closed", which the SDK surfaces directly. Mirroring production's
 * retry keeps contended tests exercising production semantics.
 */
function retryEmulatorClosedTransactions(db: Firestore): Firestore {
  const closedRe = /Transaction is invalid or closed/;
  const run = db.runTransaction.bind(db);
  db.runTransaction = (async (updateFunction, options) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run(updateFunction, options);
      } catch (error) {
        if (!(error instanceof Error) || !closedRe.test(error.message) || attempt >= 5) throw error;
      }
    }
  }) as Firestore['runTransaction'];
  return db;
}

describe.skipIf(!emulator)('Firestore PaymentsStorage (emulator)', () => {
  let app: App;
  let db: Firestore;
  const runId = randomUUID().slice(0, 8);
  let seq = 0;

  const freshStorage = () => createFirestorePaymentsStorage(db, { collection: `t_${runId}_${++seq}` });

  beforeAll(() => {
    app = initializeApp({ projectId: 'payments-firestore-test' }, `payments-${runId}`);
    db = retryEmulatorClosedTransactions(getFirestore(app));
  });

  afterAll(async () => {
    await deleteApp(app);
  });

  runPaymentsStorageSuite(
    {
      name: '@nehorai/payments-firestore',
      create: () => freshStorage(),
      sample: 5,
      timeoutMs: 120_000,
    },
    { describe, it }
  );

  describe('Firestore-specific storage behavior', () => {
    it('uses default payments_core collections and stores JSON plus minimal query fields', async () => {
      const storage = createFirestorePaymentsStorage(db);
      const id = `def_${runId}.1`;
      const checkout = makeCheckout(id, { nextCheckAtMs: null });
      const hold = makeHold(`sim:test:def_${runId}`, T);
      const doneEffect = makeEffect(`eff_${runId}`, { dueAtMs: null, doneAtMs: T });
      const attempt = {
        type: 'attempt' as const,
        id: `open_page:${id}`,
        version: 1,
        account: ACCOUNT,
        operation: 'open_page',
        terms: { amountMinor: 4900 },
        state: 'sent' as const,
        providerIds: {},
        error: null,
        sentAtMs: T,
        answeredAtMs: null,
      };
      const subscriber: Subscriber = {
        type: 'subscriber',
        id: `sub_${runId}`,
        version: 1,
        account: ACCOUNT,
        app: 'app',
        erasedAtMs: null,
        subscriptions: [
          {
            sequence: 1,
            status: 'live',
            endedReason: null,
            plan: { planId: 'pro', item: { name: 'Pro' }, amountMinor: 4900, currency: 'ILS', details: {} },
            firstCheckoutId: id,
            customerId: 'c1',
            paymentMethodId: 'pm1',
            schedule: null,
            periods: [],
            paidEndMs: null,
            entitledUntilMs: null,
            order: null,
            stop: null,
          },
        ],
        owed: [],
        orderAlerts: [],
        nextCheckAtMs: null,
      };
      const emptySubscriber: Subscriber = { ...subscriber, id: `sub_empty_${runId}`, subscriptions: [] };
      const scan: Scan = {
        type: 'scan',
        id: `sim:test:${runId}`,
        version: 1,
        account: ACCOUNT,
        startedAtMs: T,
        completeThroughMs: T,
        historyCursorMs: T,
        nextHistoryAtMs: T + 1000,
        incompleteSinceMs: null,
        nextCheckAtMs: T + 1000,
      };
      const pending: PendingPayment = {
        type: 'pending',
        id: `sim:test:pend_${runId}`,
        version: 1,
        account: ACCOUNT,
        customerId: 'c1',
        seen: { payment: PAYMENT, shown: 'unsure', shownAtMs: T, everSucceeded: false, decision: null },
        unattributedAlerted: false,
        recurringItemIds: [],
        firstSeenAtMs: T,
        nextCheckAtMs: null,
      };

      expect(await storage.commit([checkout, hold, doneEffect, attempt, subscriber, emptySubscriber, scan, pending])).toBe(true);

      const checkoutSnap = await db.collection('payments_core_checkouts').doc(encodeDocId(id)).get();
      expect(checkoutSnap.exists).toBe(true);
      expect(Object.keys(checkoutSnap.data()!).sort()).toEqual(['orderId', 'record', 'sequence']);

      const attemptSnap = await db.collection('payments_core_attempts').doc(encodeDocId(attempt.id)).get();
      expect(attemptSnap.exists).toBe(true);
      expect(Object.keys(attemptSnap.data()!)).toEqual(['record']);

      const paymentSnap = await db.collection('payments_core_payments').doc(encodeDocId(hold.id)).get();
      expect(paymentSnap.exists).toBe(true);
      expect(Object.keys(paymentSnap.data()!).sort()).toEqual(['openHoldAtMs', 'record']);

      const effectSnap = await db.collection('payments_core_effects').doc(encodeDocId(doneEffect.id)).get();
      expect(effectSnap.exists).toBe(true);
      expect(Object.keys(effectSnap.data()!)).toEqual(['record']);

      const subSnap = await db.collection('payments_core_subscribers').doc(encodeDocId(subscriber.id)).get();
      expect(subSnap.exists).toBe(true);
      expect(Object.keys(subSnap.data()!).sort()).toEqual(['customerIds', 'merchantAccount', 'provider', 'record']);

      const emptySubSnap = await db.collection('payments_core_subscribers').doc(encodeDocId(emptySubscriber.id)).get();
      expect(emptySubSnap.exists).toBe(true);
      expect(Object.keys(emptySubSnap.data()!).sort()).toEqual(['merchantAccount', 'provider', 'record']);

      const scanSnap = await db.collection('payments_core_scans').doc(encodeDocId(scan.id)).get();
      expect(scanSnap.exists).toBe(true);
      expect(Object.keys(scanSnap.data()!)).toEqual(['record']);

      const pendingSnap = await db.collection('payments_core_pending').doc(encodeDocId(pending.id)).get();
      expect(pendingSnap.exists).toBe(true);
      expect(Object.keys(pendingSnap.data()!)).toEqual(['record']);
    });

    it('round-trips nested arrays inside order.details and large JSON payloads', async () => {
      const storage = freshStorage();
      const checkout = makeCheckout('nested.1', {
        order: {
          id: 'nested',
          kind: 'bundle',
          subjectId: 'u1',
          amountMinor: 4900,
          currency: 'ILS',
          latePayment: 'grant',
          details: {
            matrix: [
              [1, 2, [3, 4]],
              [[], [null, true, '']],
            ],
            largeText: 'a'.repeat(2500),
          },
        },
      });
      expect(await storage.commit([checkout])).toBe(true);
      expect(await storage.get('checkout', 'nested.1')).toEqual(checkout);
    });

    it('stores and retrieves every Firestore-forbidden record id shape distinctly', async () => {
      const storage = freshStorage();
      const trickyIds = [
        '.',
        '..',
        '__name__',
        '__reserved__',
        'sim:test:a/b/c',
        'sim:test:a%2Fb%2Fc',
        'sim:test:a%25b',
        'sim:test:a\0b',
        'sim:test:ab',
        'sim:test:Ab',
        'sim:test:ab ',
        'sim:test:\u00e9',
        'sim:test:e\u0301',
        'long:' + 'z'.repeat(1600) + ':1',
        'long:' + 'z'.repeat(1600) + ':2',
      ];
      const records = trickyIds.map((id, i) => makeHold(id, T + i));
      expect(await storage.commit(records)).toBe(true);
      for (const record of records) {
        expect(await storage.get('payment', record.id)).toEqual(record);
      }
      expect((await storage.openHolds(100)).map((r) => r.id)).toEqual(trickyIds);
    });

    it('orders ties deterministically by (time, id) and excludes missing/null values', async () => {
      const storage = freshStorage();
      expect(
        await storage.commit([
          makeCheckout('c.1', { nextCheckAtMs: T }),
          makeCheckout('a.1', { nextCheckAtMs: T }),
          makeCheckout('b.1', { nextCheckAtMs: T }),
          makeCheckout('none.1', { nextCheckAtMs: null }),
          makeEffect('e:c', { dueAtMs: T }),
          makeEffect('e:a', { dueAtMs: T }),
          makeEffect('e:b', { dueAtMs: T }),
          makeEffect('e:none', { dueAtMs: null, doneAtMs: T }),
          makeHold('sim:test:c', T),
          makeHold('sim:test:a', T),
          makeHold('sim:test:b', T),
          makeHold('sim:test:fulfilled', T, { disposition: { status: 'fulfilled' } }),
          makeHold('sim:test:resolved', T, {
            disposition: {
              status: 'held',
              hold: { reason: 'late', heldAtMs: T, resolution: { action: 'dismissed', by: 'op', note: '', atMs: T } },
            },
          }),
        ])
      ).toBe(true);

      expect((await storage.dueCheckouts(T, 10)).map((c) => c.id)).toEqual(['a.1', 'b.1', 'c.1']);
      expect((await storage.dueCheckouts(T, 2)).map((c) => c.id)).toEqual(['a.1', 'b.1']);
      expect((await storage.dueEffects(T, 10)).map((e) => e.id)).toEqual(['e:a', 'e:b', 'e:c']);
      expect((await storage.dueEffects(T, 2)).map((e) => e.id)).toEqual(['e:a', 'e:b']);
      expect((await storage.openHolds(10)).map((p) => p.id)).toEqual(['sim:test:a', 'sim:test:b', 'sim:test:c']);
      expect((await storage.openHolds(2)).map((p) => p.id)).toEqual(['sim:test:a', 'sim:test:b']);
    });

    it('enforces the 500-write transaction limit: accepts 500 and rejects 501 without writing', async () => {
      const storage = freshStorage();
      const tooMany: PaymentsRecord[] = Array.from({ length: 501 }, (_, i) => makeEffect(`over:${i}`));
      await expect(storage.commit(tooMany)).rejects.toThrow(RangeError);
      expect(await storage.get('effect', 'over:0')).toBeNull();

      const maxBatch: PaymentsRecord[] = Array.from({ length: 500 }, (_, i) => makeEffect(`ok:${String(i).padStart(3, '0')}`));
      expect(await storage.commit(maxBatch)).toBe(true);
      expect(await storage.get('effect', 'ok:000')).toEqual(maxBatch[0]);
      expect(await storage.get('effect', 'ok:499')).toEqual(maxBatch[499]);
    }, 60_000);
  });

  describe('concurrent commits with real parallel transactions', () => {
    it('two checkouts racing to claim the same PaymentFact: one commits all records, the other writes nothing', async () => {
      const storage = freshStorage();
      const a = makeCheckout('a.1');
      const b = makeCheckout('b.1');
      expect(await storage.commit([a, b])).toBe(true);

      const sharedPaymentId = 'sim:test:shared-1';
      const [wonA, wonB] = await Promise.all([
        storage.commit([
          { ...a, version: 2, state: 'paid', winningPaymentId: 'shared-1' },
          makeHold(sharedPaymentId, T, { checkoutId: 'a.1', disposition: { status: 'fulfilled' } }),
          makeEffect('fulfil:a'),
        ]),
        storage.commit([
          { ...b, version: 2, state: 'paid', winningPaymentId: 'shared-1' },
          makeHold(sharedPaymentId, T, { checkoutId: 'b.1', disposition: { status: 'fulfilled' } }),
          makeEffect('fulfil:b'),
        ]),
      ]);

      expect([wonA, wonB].filter(Boolean)).toHaveLength(1);
      const winner = wonA ? 'a' : 'b';
      const loser = wonA ? 'b' : 'a';

      expect((await storage.get('checkout', `${winner}.1`))!.state).toBe('paid');
      expect((await storage.get('checkout', `${loser}.1`))!.state).toBe('opening');
      expect((await storage.get('payment', sharedPaymentId))!.checkoutId).toBe(`${winner}.1`);
      expect(await storage.get('effect', `fulfil:${winner}`)).not.toBeNull();
      expect(await storage.get('effect', `fulfil:${loser}`)).toBeNull();
    }, 30_000);

    it('advances a record monotonically across multiple rounds of parallel writers', async () => {
      const storage = freshStorage();
      expect(await storage.commit([makeCheckout('race.1')])).toBe(true);

      const rounds = 5;
      const racers = 6;
      for (let round = 1; round <= rounds; round++) {
        const current = (await storage.get('checkout', 'race.1'))!;
        expect(current.version).toBe(round);
        const results = await Promise.all(
          Array.from({ length: racers }, (_, i) =>
            storage.commit([
              { ...current, version: current.version + 1, winningPaymentId: `r${round}-w${i}` },
              makeEffect(`r${round}-w${i}`),
            ])
          )
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        const winnerIdx = results.indexOf(true);
        const stored = (await storage.get('checkout', 'race.1'))!;
        expect(stored.version).toBe(round + 1);
        expect(stored.winningPaymentId).toBe(`r${round}-w${winnerIdx}`);
        for (let i = 0; i < racers; i++) {
          expect((await storage.get('effect', `r${round}-w${i}`)) !== null).toBe(i === winnerIdx);
        }
      }
    }, 60_000);

    it('handles overlapping 3-record commits in reversed order without deadlock', async () => {
      const storage = freshStorage();
      const [a, b, c] = [makeCheckout('a.1'), makeCheckout('b.1'), makeCheckout('c.1')];
      expect(await storage.commit([a, b, c])).toBe(true);

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => {
          const writes: PaymentsRecord[] =
            i % 2 === 0
              ? [
                  { ...a, version: 2, winningPaymentId: `w${i}` },
                  { ...b, version: 2, winningPaymentId: `w${i}` },
                  { ...c, version: 2, winningPaymentId: `w${i}` },
                ]
              : [
                  { ...c, version: 2, winningPaymentId: `w${i}` },
                  { ...b, version: 2, winningPaymentId: `w${i}` },
                  { ...a, version: 2, winningPaymentId: `w${i}` },
                ];
          return storage.commit(writes);
        })
      );

      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = `w${results.indexOf(true)}`;
      for (const id of ['a.1', 'b.1', 'c.1']) {
        const rec = (await storage.get('checkout', id))!;
        expect(rec.version).toBe(2);
        expect(rec.winningPaymentId).toBe(winner);
      }
    }, 30_000);
  });
});
