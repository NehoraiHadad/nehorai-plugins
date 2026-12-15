import type { Checkout, Effect, PaymentFact, PaymentsRecord, RecordOf, RecordType } from './records.js';

/** The record that was not as the caller last read it. */
export interface CommitConflict {
  type: RecordType;
  id: string;
}

export type CommitResult = { ok: true } | { ok: false; conflict: CommitConflict };

/**
 * Where the core keeps its records. Small on purpose: every guarantee of the core rests on
 * `commit`, and it fits in one Firestore transaction, one Postgres transaction or one SQL function.
 *
 * `version` is optimistic locking. A record is read, a pure function computes the next one with
 * `version + 1`, and `commit` writes it only if nobody wrote it in between. So no lock is held
 * and no callback runs inside a transaction: a provider is never called from within one.
 *
 * An adapter is done when it passes the storage suite in @nehorai/payments-conformance.
 */
export interface PaymentsStorage {
  /**
   * Write every record or none. A record with version 1 must not exist yet; any other must be
   * stored with exactly `version - 1`. When one is not, nothing is written and one such record is
   * named: the caller reads again and decides again.
   *
   * Throws only when the database fails. Whether it wrote is then unknown, and the caller again
   * reads and decides again: the versions tell.
   *
   * Two commits writing the same records must not deadlock: write in one order (type, then id).
   */
  commit(records: readonly PaymentsRecord[]): Promise<CommitResult>;

  get<T extends RecordType>(type: T, id: string): Promise<RecordOf<T> | null>;

  /** The order's checkout with the highest `sequence`. */
  latestCheckout(orderId: string): Promise<Checkout | null>;

  /** Checkouts with `nextCheckAtMs <= nowMs`, the longest due first. An indexed query. */
  dueCheckouts(nowMs: number, limit: number): Promise<Checkout[]>;

  /** Effects with `dueAtMs <= nowMs`, the longest due first. An indexed query. */
  dueEffects(nowMs: number, limit: number): Promise<Effect[]>;

  /** Held payments nobody resolved yet, the longest held first. An indexed query. */
  openHolds(limit: number): Promise<PaymentFact[]>;
}
