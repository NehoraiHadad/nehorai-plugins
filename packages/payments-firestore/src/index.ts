/**
 * @nehorai/payments-firestore: Firestore {@link SubscriptionStorage} for `@nehorai/payments/core`.
 *
 * Each record type lives in its own top-level collection under a configurable prefix. Every
 * document stores the full record as a JSON string (the only source of truth) plus the few
 * top-level fields the indexed queries need, omitting fields whose value is null/none.
 */
import { hasCustomer, oldestOpenOwed } from '@nehorai/payments/core';
import {
  FieldPath,
  type CollectionReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
  type Query,
} from 'firebase-admin/firestore';
import type {
  Checkout,
  Effect,
  PaymentFact,
  PaymentsRecord,
  PendingPayment,
  ProviderAccount,
  ProviderEvent,
  ReadMark,
  GrantReader,
  Reversal,
  RecordOf,
  RecordType,
  Subscriber,
  SubscriptionStorage,
} from '@nehorai/payments/core';
import { encodeDocId } from './doc-id.js';

export interface FirestorePaymentsStorageOptions {
  /** Prefix for the collections (`<prefix>_checkouts`, `<prefix>_subscribers`, etc.). Default: `'payments_core'`. */
  collection?: string;
}

const DEFAULT_COLLECTION = 'payments_core';
/** Firestore caps a single transaction commit at 500 writes. */
const MAX_TRANSACTION_WRITES = 500;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function checkCollectionPrefix(prefix: string): void {
  if (
    typeof prefix !== 'string' ||
    prefix.length === 0 ||
    prefix.includes('/') ||
    prefix === '.' ||
    prefix === '..' ||
    /^__.*__$/.test(prefix) ||
    Buffer.byteLength(prefix, 'utf8') > 1400
  ) {
    throw new TypeError(`Invalid collection prefix: ${JSON.stringify(prefix)}`);
  }
}

function checkTime(nowMs: number): void {
  if (typeof nowMs !== 'number' || Number.isNaN(nowMs)) {
    throw new TypeError(`nowMs must be a number, got ${String(nowMs)}`);
  }
}

/** Returns false when the caller asked for 0 rows so Firestore never receives `.limit(0)`. */
function checkLimit(limit: number): boolean {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError(`limit must be a non-negative integer, got ${String(limit)}`);
  }
  return limit > 0;
}

function toDocument(record: PaymentsRecord): Record<string, unknown> {
  // Store the whole record as JSON so nested arrays (e.g. inside `order.details`) and exact JSON
  // shapes round-trip despite Firestore rejecting nested arrays.
  const doc: Record<string, unknown> = { record: JSON.stringify(record) };
  if (record.type === 'checkout') {
    doc.orderId = record.order.id;
    doc.sequence = record.sequence;
    if (record.nextCheckAtMs !== null) doc.nextCheckAtMs = record.nextCheckAtMs;
  } else if (record.type === 'effect') {
    if (record.dueAtMs !== null) doc.dueAtMs = record.dueAtMs;
  } else if (record.type === 'payment') {
    if (record.disposition.status === 'held' && record.disposition.hold.resolution === null) {
      doc.openHoldAtMs = record.disposition.hold.heldAtMs;
    }
  } else if (record.type === 'subscriber') {
    const oldest = oldestOpenOwed(record);
    if (oldest !== null) doc.openOwedAtMs = oldest;
    doc.provider = record.account.provider;
    doc.merchantAccount = record.account.merchantAccount;
    const customerIds = [
      ...new Set(record.subscriptions.flatMap((sub) => (sub.customerId === null ? [] : [sub.customerId]))),
    ];
    if (customerIds.length > 0) doc.customerIds = customerIds;
    if (record.nextCheckAtMs !== null) doc.nextCheckAtMs = record.nextCheckAtMs;
  } else if (record.type === 'pending' || record.type === 'reversal') {
    if (record.type === 'reversal') doc.paymentKey = record.paymentKey;
    if (record.nextCheckAtMs !== null) doc.nextCheckAtMs = record.nextCheckAtMs;
  }
  if (record.type === 'providerEvent' || record.type === 'readMark') {
    const key = (id: string) => JSON.stringify([record.account.provider, record.account.merchantAccount, id]);
    if (record.type === 'providerEvent') {
      if (record.orderId) doc.orderKey = key(record.orderId);
      if (!record.handled) doc.unhandledAtMs = record.receivedAtMs;
      doc.captureKeys = [...new Set([...(record.captureIds ?? []), ...(record.captureId ? [record.captureId] : [])])].map(key);
    } else if (record.closedAtMs == null) {
      doc.openOrderKey = key(record.orderId);
      doc.openedAtMs = record.openedAtMs;
    }
  }
  return doc;
}

function fromSnapshot<T extends PaymentsRecord>(snap: DocumentSnapshot): T {
  const raw = snap.get('record');
  if (typeof raw !== 'string') {
    throw new Error(`Corrupt payments record at ${snap.ref.path}: missing JSON record`);
  }
  return JSON.parse(raw) as T;
}

/** Create a {@link SubscriptionStorage} backed by Cloud Firestore via `firebase-admin/firestore`. */
export function createFirestorePaymentsStorage(
  db: Firestore,
  options: FirestorePaymentsStorageOptions = {}
): SubscriptionStorage & { grantReader(tx: Transaction): GrantReader } {
  const prefix = options.collection ?? DEFAULT_COLLECTION;
  checkCollectionPrefix(prefix);

  const collections: Record<RecordType, CollectionReference> = {
    providerEvent: db.collection(`${prefix}_provider_events`),
    readMark: db.collection(`${prefix}_read_marks`),
    checkout: db.collection(`${prefix}_checkouts`),
    providerActivity: db.collection(`${prefix}_provider_activity`),
    attempt: db.collection(`${prefix}_attempts`),
    payment: db.collection(`${prefix}_payments`),
    effect: db.collection(`${prefix}_effects`),
    subscriber: db.collection(`${prefix}_subscribers`),
    scan: db.collection(`${prefix}_scans`),
    reversal: db.collection(`${prefix}_reversals`),
    reversalClaim: db.collection(`${prefix}_reversal_claims`),
    pending: db.collection(`${prefix}_pending`),
  };

  function collectionFor(type: RecordType): CollectionReference {
    if (!Object.prototype.hasOwnProperty.call(collections, type)) {
      throw new TypeError(`Unknown record type: ${String(type)}`);
    }
    return collections[type];
  }

  function grantReader(tx?: Transaction): GrantReader {
    const query = (q: Query) => (tx ? tx.get(q) : q.get());
    return {
      async get<T extends RecordType>(type: T, id: string): Promise<RecordOf<T> | null> {
        const ref = collectionFor(type).doc(encodeDocId(id));
        const snap = tx ? await tx.get(ref) : await ref.get();
        return snap.exists ? fromSnapshot<RecordOf<T>>(snap) : null;
      },

      async eventsForOrder({ provider, merchantAccount }, orderId, captureId) {
        const key = (id: string) => JSON.stringify([provider, merchantAccount, id]);
        const events = collections.providerEvent;
        const rows = (await query(events.where('orderKey', '==', key(orderId)))).docs;
        if (captureId) rows.push(...(await query(events.where('captureKeys', 'array-contains', key(captureId)))).docs);
        return [...new Map(rows.map((row) => [row.id, fromSnapshot<ProviderEvent>(row)])).values()];
      },
      async openReadMarks({ provider, merchantAccount }, orderId) {
        const key = JSON.stringify([provider, merchantAccount, orderId]);
        return (await query(collections.readMark.where('openOrderKey', '==', key))).docs
          .map(fromSnapshot<ReadMark>)
          .filter((m) => m.closedAtMs == null);
      },
    };
  }

  return {
    ...grantReader(),
    grantReader,
    async commit(records: readonly PaymentsRecord[]): Promise<boolean> {
      if (records.length === 0) return true;
      if (records.length > MAX_TRANSACTION_WRITES) {
        throw new RangeError(
          `commit cannot write ${records.length} records: Firestore transactions hold at most ${MAX_TRANSACTION_WRITES}`
        );
      }

      const seen = new Set<string>();
      const prepared = records.map((record) => {
        const col = collectionFor(record.type);
        const docId = encodeDocId(record.id);
        const key = `${record.type}/${record.id}`;
        if (seen.has(key)) throw new TypeError(`commit writes ${key} twice`);
        seen.add(key);
        if (!Number.isSafeInteger(record.version) || record.version < 1) {
          throw new TypeError(`${key} has version ${record.version}`);
        }
        return {
          type: record.type,
          id: record.id,
          version: record.version,
          ref: col.doc(docId),
          doc: toDocument(record),
        };
      });

      // Read and write in one deterministic order (type, then id) so overlapping commits never deadlock.
      prepared.sort((a, b) => byText(a.type, b.type) || byText(a.id, b.id));
      const refs = prepared.map((item) => item.ref);

      return db.runTransaction(async (tx) => {
        const snapshots = await tx.getAll(...refs);
        for (let i = 0; i < prepared.length; i++) {
          const snap = snapshots[i]!;
          let currentVersion = 0;
          if (snap.exists) {
            const stored = fromSnapshot(snap);
            if (!Number.isSafeInteger(stored.version) || stored.version < 1) {
              throw new Error(`Corrupt payments record at ${snap.ref.path}: invalid version`);
            }
            currentVersion = stored.version;
          }
          if (currentVersion !== prepared[i]!.version - 1) return false;
        }
        for (const item of prepared) {
          tx.set(item.ref, item.doc);
        }
        return true;
      });
    },

    async latestCheckout(orderId: string): Promise<Checkout | null> {
      const snap = await collections.checkout.where('orderId', '==', orderId).orderBy('sequence', 'desc').limit(1).get();
      const doc = snap.docs[0];
      return doc ? fromSnapshot<Checkout>(doc) : null;
    },

    async dueCheckouts(nowMs: number, limit: number): Promise<Checkout[]> {
      checkTime(nowMs);
      if (!checkLimit(limit)) return [];
      const snap = await collections.checkout
        .where('nextCheckAtMs', '<=', nowMs)
        .orderBy('nextCheckAtMs', 'asc')
        .orderBy(FieldPath.documentId(), 'asc')
        .limit(limit)
        .get();
      return snap.docs.map((doc) => fromSnapshot<Checkout>(doc));
    },

    async dueEffects(nowMs: number, limit: number): Promise<Effect[]> {
      checkTime(nowMs);
      if (!checkLimit(limit)) return [];
      const snap = await collections.effect
        .where('dueAtMs', '<=', nowMs)
        .orderBy('dueAtMs', 'asc')
        .orderBy(FieldPath.documentId(), 'asc')
        .limit(limit)
        .get();
      return snap.docs.map((doc) => fromSnapshot<Effect>(doc));
    },

    async openHolds(limit: number): Promise<PaymentFact[]> {
      if (!checkLimit(limit)) return [];
      const snap = await collections.payment.orderBy('openHoldAtMs', 'asc').orderBy(FieldPath.documentId(), 'asc').limit(limit).get();
      return snap.docs.map((doc) => fromSnapshot<PaymentFact>(doc));
    },

    async subscribersWithOpenOwed(limit) {
      if (!checkLimit(limit)) return [];
      const snap = await collections.subscriber.orderBy('openOwedAtMs', 'asc').orderBy(FieldPath.documentId(), 'asc').limit(limit).get();
      return snap.docs.map((doc) => fromSnapshot<Subscriber>(doc));
    },

    async dueSubscribers(nowMs: number, limit: number): Promise<Subscriber[]> {
      checkTime(nowMs);
      if (!checkLimit(limit)) return [];
      const snap = await collections.subscriber
        .where('nextCheckAtMs', '<=', nowMs)
        .orderBy('nextCheckAtMs', 'asc')
        .orderBy(FieldPath.documentId(), 'asc')
        .limit(limit)
        .get();
      return snap.docs.map((doc) => fromSnapshot<Subscriber>(doc));
    },

    async dueReversals(nowMs, limit) {
      checkTime(nowMs);
      if (!checkLimit(limit)) return [];
      const snap = await collections.reversal
        .where('nextCheckAtMs', '<=', nowMs)
        .orderBy('nextCheckAtMs')
        .orderBy(FieldPath.documentId())
        .limit(limit)
        .get();
      return snap.docs.map((doc) => fromSnapshot<Reversal>(doc));
    },

    async unhandledEvents() {
      return (
        await collections.providerEvent.where('unhandledAtMs', '>=', Number.MIN_SAFE_INTEGER).orderBy('unhandledAtMs', 'desc').get()
      ).docs
        .map(fromSnapshot<ProviderEvent>)
        .filter((e) => !e.handled);
    },
    async staleReadMarks(untilMs) {
      return (await collections.readMark.where('openedAtMs', '<=', untilMs).get()).docs
        .map(fromSnapshot<ReadMark>)
        .filter((m) => m.closedAtMs == null);
    },
    async reversalsForPayment(paymentKey) {
      const snap = await collections.reversal.where('paymentKey', '==', paymentKey).get();
      return snap.docs.map((doc) => fromSnapshot<Reversal>(doc));
    },

    async duePending(nowMs: number, limit: number): Promise<PendingPayment[]> {
      checkTime(nowMs);
      if (!checkLimit(limit)) return [];
      const snap = await collections.pending
        .where('nextCheckAtMs', '<=', nowMs)
        .orderBy('nextCheckAtMs', 'asc')
        .orderBy(FieldPath.documentId(), 'asc')
        .limit(limit)
        .get();
      return snap.docs.map((doc) => fromSnapshot<PendingPayment>(doc));
    },

    async subscribersByCustomer(account: ProviderAccount, customerId: string): Promise<Subscriber[]> {
      // `customerIds` names the customers of every subscription, whatever account each is on, on every
      // document ever written. The account is matched here: one customer id has a handful of subscribers.
      const snap = await collections.subscriber.where('customerIds', 'array-contains', customerId).get();
      return snap.docs.map((doc) => fromSnapshot<Subscriber>(doc)).filter((s) => hasCustomer(s, account, customerId));
    },

    async undecidedPending(account: ProviderAccount, customerId: string): Promise<PendingPayment[]> {
      // Undecided renewals are a short queue: every one is decided within days (`decidePayment`). Reading the
      // queue by the field every undecided row already has needs no new field, so rows written by older
      // versions are found too.
      const snap = await collections.pending.where('nextCheckAtMs', '>=', Number.MIN_SAFE_INTEGER).get();
      return snap.docs
        .map((doc) => fromSnapshot<PendingPayment>(doc))
        .filter(
          (p) =>
            p.nextCheckAtMs !== null &&
            p.customerId === customerId &&
            p.account.provider === account.provider &&
            p.account.merchantAccount === account.merchantAccount
        );
    },
  };
}
