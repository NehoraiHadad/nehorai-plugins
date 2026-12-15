import type { Firestore } from 'firebase-admin/firestore';
import type { Checkout, Effect, PaymentsRecord } from '@nehorai/payments/core';
import { describe, expect, it } from 'vitest';
import { createFirestorePaymentsStorage } from '../src/index.js';
import { encodeDocId } from '../src/doc-id.js';

const T = 1_800_000_000_000;

function makeEffect(id: string, version = 1): Effect {
  return {
    type: 'effect',
    id,
    version,
    task: { kind: 'alert', alert: { reason: 'payment_held', checkoutId: null, paymentId: null, detail: '' } },
    dueAtMs: T,
    tries: 0,
    lastError: null,
    createdAtMs: T,
    doneAtMs: null,
  };
}

function makeCheckout(id: string, version = 1): Checkout {
  return {
    type: 'checkout',
    id,
    version,
    account: { provider: 'sim', merchantAccount: 'test' },
    reference: `app:${id}`,
    order: { id: 'a', kind: 'pack', subjectId: 'u', amountMinor: 100, currency: 'ILS', latePayment: 'grant', details: {} },
    sequence: 1,
    page: { url: null, openedAtMs: T, expiresAtMs: T + 60_000 },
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
  };
}

/** A stub that throws if Firestore is ever touched, proving pre-flight validation fails before any RPC. */
function untouchedDb(): Firestore {
  const collection = () => ({
    doc: () => ({}),
  });
  return {
    collection,
    runTransaction: () => {
      throw new Error('runTransaction must not be called');
    },
  } as unknown as Firestore;
}

describe('encodeDocId', () => {
  const forbiddenInRawFirestore = [
    '',
    '.',
    '..',
    '__name__',
    '__reserved__',
    'a/b',
    'sim:test:a/b/c',
    'sim:test:a%2Fb',
    'sim:test:a%25b',
    'sim:test:a\0b',
    'sim:test:ab',
    'sim:test:Ab',
    'sim:test:ab ',
    'sim:test:\u00e9',
    'sim:test:e\u0301',
    'r:already-prefixed',
    'h:' + '0'.repeat(64),
  ];

  it('produces valid, distinct Firestore doc ids for every tricky input', () => {
    const encoded = forbiddenInRawFirestore.map((id) => encodeDocId(id));
    expect(new Set(encoded).size).toBe(forbiddenInRawFirestore.length);
    for (let i = 0; i < forbiddenInRawFirestore.length; i++) {
      const docId = encoded[i]!;
      expect(docId.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(docId, 'utf8')).toBeLessThanOrEqual(1500);
      expect(docId).not.toContain('/');
      expect(docId).not.toBe('.');
      expect(docId).not.toBe('..');
      expect(docId).not.toMatch(/^__.*__$/);
    }
  });

  it('hashes ids that exceed 1,500 UTF-8 bytes into a disjoint namespace', () => {
    const longA = 'x'.repeat(1600) + 'a';
    const longB = 'x'.repeat(1600) + 'b';
    const docA = encodeDocId(longA);
    const docB = encodeDocId(longB);
    expect(docA).toMatch(/^h:[0-9a-f]{64}$/);
    expect(docB).toMatch(/^h:[0-9a-f]{64}$/);
    expect(docA).not.toBe(docB);
    // A normal id literally matching the hashed doc id cannot collide with it.
    expect(encodeDocId(docA)).toBe(`r:${docA}`);
    expect(encodeDocId(docA)).not.toBe(docA);
  });
});

describe('createFirestorePaymentsStorage validation', () => {
  it('rejects invalid collection prefixes', () => {
    const db = untouchedDb();
    for (const bad of ['', 'a/b', '.', '..', '__reserved__', 'x'.repeat(1401)]) {
      expect(() => createFirestorePaymentsStorage(db, { collection: bad })).toThrow(TypeError);
    }
  });

  it('returns true for an empty commit without starting a transaction', async () => {
    const storage = createFirestorePaymentsStorage(untouchedDb());
    expect(await storage.commit([])).toBe(true);
  });

  it('fails loudly on commits exceeding Firestore transaction write limit (500)', async () => {
    const storage = createFirestorePaymentsStorage(untouchedDb());
    const records: PaymentsRecord[] = Array.from({ length: 501 }, (_, i) => makeEffect(`e:${i}`));
    await expect(storage.commit(records)).rejects.toThrow(RangeError);
  });

  it('rejects duplicate records and invalid versions before starting a transaction', async () => {
    const storage = createFirestorePaymentsStorage(untouchedDb());
    await expect(storage.commit([makeCheckout('a.1'), makeCheckout('a.1')])).rejects.toThrow(TypeError);
    await expect(storage.commit([makeCheckout('a.1', 0)])).rejects.toThrow(TypeError);
    await expect(storage.commit([makeCheckout('a.1', -1)])).rejects.toThrow(TypeError);
    await expect(storage.commit([makeCheckout('a.1', 1.5)])).rejects.toThrow(TypeError);
    await expect(storage.commit([makeCheckout('a.1', Number.NaN)])).rejects.toThrow(TypeError);
  });

  it('returns empty arrays for limit 0 and rejects negative or non-integer limits', async () => {
    const storage = createFirestorePaymentsStorage(untouchedDb());
    expect(await storage.dueCheckouts(T, 0)).toEqual([]);
    expect(await storage.dueEffects(T, 0)).toEqual([]);
    expect(await storage.openHolds(0)).toEqual([]);
    expect(await storage.dueSubscribers(T, 0)).toEqual([]);
    expect(await storage.duePending(T, 0)).toEqual([]);
    await expect(storage.dueCheckouts(T, -1)).rejects.toThrow(TypeError);
    await expect(storage.dueEffects(T, 1.5)).rejects.toThrow(TypeError);
    await expect(storage.openHolds(Number.NaN)).rejects.toThrow(TypeError);
    await expect(storage.dueSubscribers(T, -1)).rejects.toThrow(TypeError);
    await expect(storage.duePending(T, 1.5)).rejects.toThrow(TypeError);
  });
});
