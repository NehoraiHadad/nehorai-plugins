import type { Checkout, Effect, PaymentFact, PaymentsRecord, ProviderAccount, RecordOf, RecordType } from './records.js';
import { oldestOpenOwed } from './storage.js';
import type { SubscriptionStorage } from './subscriptions.js';

const key = (type: RecordType, id: string) => `${type}/${id}`;
/** Records are plain JSON: what JSON would not carry, a database would not either. */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** {@link SubscriptionStorage} in memory, for tests. Records are copied in and out, as a database does. */
export class InMemoryPaymentsStorage implements SubscriptionStorage {
  private readonly records = new Map<string, PaymentsRecord>();

  async commit(records: readonly PaymentsRecord[]): Promise<boolean> {
    // No await between the checks and the writes: that is what makes it atomic here.
    const keys = new Set<string>();
    for (const { type, id, version } of records) {
      if (keys.has(key(type, id))) throw new TypeError(`commit writes ${key(type, id)} twice`);
      keys.add(key(type, id));
      if (!Number.isSafeInteger(version) || version < 1) throw new TypeError(`${key(type, id)} has version ${version}`);
      if ((this.records.get(key(type, id))?.version ?? 0) !== version - 1) return false;
    }
    for (const record of copy(records)) this.records.set(key(record.type, record.id), record);
    return true;
  }

  async get<T extends RecordType>(type: T, id: string): Promise<RecordOf<T> | null> {
    return copy((this.records.get(key(type, id)) as RecordOf<T> | undefined) ?? null);
  }

  async unhandledEvents() {
    return copy(this.all('providerEvent').filter(e => !e.handled).sort((a,b) => b.receivedAtMs - a.receivedAtMs));
  }

  async eventsForOrder(account: ProviderAccount, orderId: string, captureId?: string) {
    return copy(this.all('providerEvent').filter(e => sameAccount(e.account, account) &&
      (e.orderId === orderId || (captureId && (e.captureId === captureId || e.captureIds?.includes(captureId))))));
  }

  async openReadMarks(account: ProviderAccount, orderId: string) {
    return copy(this.all('readMark').filter(m => sameAccount(m.account, account) && m.orderId === orderId && m.closedAtMs == null));
  }

  async staleReadMarks(untilMs: number) {
    return copy(this.all('readMark').filter(m => m.closedAtMs == null && m.openedAtMs <= untilMs));
  }

  async latestCheckout(orderId: string): Promise<Checkout | null> {
    const all = this.all('checkout').filter((c) => c.order.id === orderId);
    return copy(all.sort((a, b) => b.sequence - a.sequence)[0] ?? null);
  }

  async dueCheckouts(nowMs: number, limit: number): Promise<Checkout[]> {
    return this.oldest('checkout', (c) => c.nextCheckAtMs, nowMs, limit);
  }

  async subscribersWithOpenOwed(limit: number) {
    return this.oldest('subscriber', oldestOpenOwed, Number.POSITIVE_INFINITY, limit);
  }

  async dueSubscribers(nowMs: number, limit: number) {
    return this.oldest('subscriber', (s) => s.nextCheckAtMs, nowMs, limit);
  }

  async dueReversals(nowMs: number, limit: number) {
    return this.oldest('reversal', (r) => r.nextCheckAtMs, nowMs, limit);
  }

  async reversalsForPayment(paymentKey: string) {
    return copy(this.all('reversal').filter((r) => r.paymentKey === paymentKey));
  }

  async duePending(nowMs: number, limit: number) {
    return this.oldest('pending', (p) => p.nextCheckAtMs, nowMs, limit);
  }

  async subscribersByCustomer({ provider, merchantAccount }: ProviderAccount, customerId: string) {
    return copy(
      this.all('subscriber').filter(
        (s) =>
          s.account.provider === provider &&
          s.account.merchantAccount === merchantAccount &&
          s.subscriptions.some((sub) => sub.customerId === customerId)
      )
    );
  }

  async undecidedPending({ provider, merchantAccount }: ProviderAccount, customerId: string) {
    return copy(
      this.all('pending').filter(
        (p) =>
          p.nextCheckAtMs !== null &&
          p.customerId === customerId &&
          p.account.provider === provider &&
          p.account.merchantAccount === merchantAccount
      )
    );
  }

  async dueEffects(nowMs: number, limit: number): Promise<Effect[]> {
    return this.oldest('effect', (e) => e.dueAtMs, nowMs, limit);
  }

  async openHolds(limit: number): Promise<PaymentFact[]> {
    const heldAt = ({ disposition }: PaymentFact) =>
      disposition.status === 'held' && disposition.hold.resolution === null ? disposition.hold.heldAtMs : null;
    return this.oldest('payment', heldAt, Number.POSITIVE_INFINITY, limit);
  }

  /** The stored records themselves: copied before they leave. */
  private all<T extends RecordType>(type: T): RecordOf<T>[] {
    return [...this.records.values()].filter((r): r is RecordOf<T> => r.type === type);
  }

  private oldest<T extends RecordType>(type: T, time: (record: RecordOf<T>) => number | null, untilMs: number, limit: number): RecordOf<T>[] {
    const found = this.all(type)
      .flatMap((record) => {
        const atMs = time(record);
        return atMs !== null && atMs <= untilMs ? [{ record, atMs }] : [];
      })
      .sort((a, b) => a.atMs - b.atMs || byText(a.record.id, b.record.id))
      .slice(0, limit)
      .map(({ record }) => record);
    return copy(found);
  }
}

function sameAccount(a: ProviderAccount, b: ProviderAccount) {
  return a.provider === b.provider && a.merchantAccount === b.merchantAccount;
}
