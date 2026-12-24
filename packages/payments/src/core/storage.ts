import { checkoutId } from './records.js';
import type { Subscriber, Subscription } from './subscriptions.js';
import type { Reversal } from './reversals.js';
import type {
  ProviderAccount,
  ProviderEvent,
  ReadMark,
  Checkout,
  Effect,
  PaymentFact,
  PaymentsRecord,
  RecordOf,
  RecordType,
} from './records.js';

/** Supply these reads from the same transaction that writes the purchase. */
export type GrantReader = Pick<PaymentsStorage, 'get' | 'eventsForOrder' | 'openReadMarks'>;

export function oldestOpenOwed(subscriber: Subscriber): number | null {
  let oldest: number | null = null;
  for (const entry of subscriber.owed) {
    if (!entry.resolution && (oldest === null || entry.openedAtMs < oldest)) oldest = entry.openedAtMs;
  }
  return oldest;
}

/** The account a subscription is billed on. A subscriber may hold subscriptions on several. */
export function accountOf(subscriber: Subscriber, sub: Subscription): ProviderAccount {
  return sub.account ?? subscriber.account;
}

export function sameAccount(a: ProviderAccount, b: ProviderAccount): boolean {
  return a.provider === b.provider && a.merchantAccount === b.merchantAccount;
}

/** Whether one of the subscriptions is this customer's, on this account. */
export function hasCustomer(subscriber: Subscriber, account: ProviderAccount, customerId: string): boolean {
  return subscriber.subscriptions.some((sub) => sub.customerId === customerId && sameAccount(accountOf(subscriber, sub), account));
}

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
  unhandledEvents(): Promise<ProviderEvent[]>;
  eventsForOrder(account: ProviderAccount, orderId: string, captureId?: string): Promise<ProviderEvent[]>;
  openReadMarks(account: ProviderAccount, orderId: string): Promise<ReadMark[]>;
  staleReadMarks(untilMs: number): Promise<ReadMark[]>;
  dueReversals(nowMs: number, limit: number): Promise<Reversal[]>;
  reversalsForPayment(paymentKey: string): Promise<Reversal[]>;

  /**
   * Write every record or none. A record with version 1 must not exist yet; any other must be
   * stored with exactly `version - 1`. True when written. False when one is not as required, and
   * then nothing is written: the caller reads again and decides again.
   *
   * Throws only when the database fails. Whether it wrote is then unknown, and the caller again
   * reads and decides again: the versions tell.
   *
   * Two commits writing the same records must not deadlock: write in one order (type, then id).
   */
  commit(records: readonly PaymentsRecord[]): Promise<boolean>;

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

export const providerQuietId = (subjectId: string) => `provider_quiet:${subjectId}`;

/** Whether the core has found, after an erasure, that nothing at the provider can bill this subject any more. */
export async function isProviderQuiet(reader: Pick<PaymentsStorage, 'get'>, subjectId: string): Promise<boolean> {
  return (await reader.get('effect', providerQuietId(subjectId))) !== null;
}

/** An order's checkouts, the newest first, at most `limit`. */
export async function checkoutsOf(storage: Pick<PaymentsStorage, 'get' | 'latestCheckout'>, orderId: string, limit = 10): Promise<Checkout[]> {
  const latest = await storage.latestCheckout(orderId);
  if (!latest) return [];
  const found = [latest];
  for (let sequence = latest.sequence - 1; sequence >= 1 && found.length < limit; sequence--) {
    const earlier = await storage.get('checkout', checkoutId(orderId, sequence));
    if (earlier) found.push(earlier);
  }
  return found;
}

/**
 * After a commit of `decideCheckout`'s writes was refused: which of its payments are recorded for
 * another checkout. Add them to `recordedElsewhere` before deciding again, or it is refused forever.
 */
export async function paymentsRecordedElsewhere(storage: PaymentsStorage, { checkout, writes }: { checkout: Checkout; writes: readonly PaymentsRecord[] }): Promise<string[]> {
  const found: string[] = [];
  for (const record of writes) {
    if (record.type !== 'payment') continue;
    const fact = await storage.get('payment', record.id);
    if (fact !== null && fact.checkoutId !== checkout.id) found.push(fact.payment.paymentId);
  }
  return found;
}
