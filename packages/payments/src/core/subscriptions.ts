import type { Listing, ProviderResult, ReadResult, RecurringStatus } from '../types/provider-result.js';
import type { Order, ProviderAccount, ProviderPayment, SeenPayment, Shown } from './records.js';
import type { PaymentsStorage } from './storage.js';

export interface Plan extends Pick<Order, 'amountMinor' | 'currency' | 'details'> {
  planId: string;
  item: { name: string; id?: string };
}

export interface Schedule {
  anchorDay: number;
  /** Israel calendar date, YYYY-MM-DD. */
  period1Start: string;
}

export interface OrderTerms {
  reference: string;
  customerId: string;
  /** Method supplied at creation, even after the customer changes cards. */
  paymentMethodId: string;
  amountMinor: number;
  currency: string;
  quantity: number;
  dateStart: string;
}

export interface StandingOrder {
  terms: OrderTerms | null;
  state: 'never' | 'wanted' | 'creating' | 'not_created' | 'unresolved' | 'exists' | 'ended';
  attemptKeys: string[];
  recurringItemId: string | null;
  status: RecurringStatus;
  providerStatus: number | null;
  statusReadAtMs: number | null;
  termsMismatch: boolean;
  /** Possibly billable ids under review, including any live bound item. */
  observedIds?: string[];
  /** Terminal evidence may arrive before the create response identifies our item. */
  endedIds?: string[];
  missing?: boolean;
  resolution?: { ids: string[]; by: string; note: string; atMs: number };
  quietAfterMs: number | null;
  nextReadAtMs: number | null;
  retryAtMs: number | null;
}

export interface Stop {
  by: 'user' | 'admin' | 'system' | 'erasure' | 'customer_at_sumit';
  reason: string;
  atMs: number;
  /** When a pending resume of this stop was withdrawn. */
  withdrawnAtMs?: number;
}

export interface Subscription {
  sequence: number;
  /** The account it is billed on. Absent on older records: the subscriber's own (see `accountOf`). */
  account?: ProviderAccount;
  status: 'awaiting_first_payment' | 'live' | 'ended';
  endedReason: 'reversed' | 'not_paid' | 'stopped' | 'unpaid' | 'erased' | null;
  plan: Plan;
  firstCheckoutId: string;
  customerId: string | null;
  /** Last known method from the first payment or an admitted renewal. */
  paymentMethodId: string | null;
  schedule: Schedule | null;
  periods: Array<{ index: number; paymentKey: string; admittedAtMs: number; reversedAtMs?: number }>;
  paidEndMs: number | null;
  entitledUntilMs: number | null;
  order: StandingOrder | null;
  stop: Stop | null;
  resume?: { atMs: number } | null;
  pastOrders?: StandingOrder[];
}

export interface Owed {
  paymentKey: string;
  kind: 'refund' | 'late_grant' | 'superseded';
  reason: string;
  openedAtMs: number;
  resolution: { by: string; note: string; atMs: number } | null;
}

export interface Subscriber {
  type: 'subscriber';
  id: string;
  version: number;
  account: ProviderAccount;
  app: string;
  erasedAtMs: number | null;
  subscriptions: Subscription[];
  owed: Owed[];
  orderAlerts: string[];
  nextCheckAtMs: number | null;
}

export interface Scan {
  type: 'scan';
  id: string;
  version: number;
  account: ProviderAccount;
  startedAtMs: number;
  completeThroughMs: number;
  historyCursorMs: number;
  nextHistoryAtMs: number;
  incompleteSinceMs: number | null;
  nextCheckAtMs: number;
}

export interface RenewalRow {
  payment: ProviderPayment;
  shown: Shown;
  recurringItemIds: string[];
  reference: string | null;
}

/** The whole payment judged against its list row. A contradiction requires immediate review. */
export interface RenewalLookup extends Omit<RenewalRow, 'shown'> {
  shown: Shown | 'contradictory';
}

export interface RenewalEvidence {
  listed: SeenPayment;
  recurringItemIds: string[];
  lookup: RenewalLookup;
  readAtMs: number;
}

export interface PendingPayment {
  type: 'pending';
  id: string;
  version: number;
  account: ProviderAccount;
  customerId: string;
  seen: SeenPayment;
  unattributedAlerted: boolean;
  recurringItemIds: string[];
  firstSeenAtMs: number;
  nextCheckAtMs: number | null;
}

export interface SubscriptionStorage extends PaymentsStorage {
  /** One subscriber per result, ordered by their oldest unresolved obligation. */
  subscribersWithOpenOwed(limit: number): Promise<Subscriber[]>;
  dueSubscribers(nowMs: number, limit: number): Promise<Subscriber[]>;
  duePending(nowMs: number, limit: number): Promise<PendingPayment[]>;
  subscribersByCustomer(account: ProviderAccount, customerId: string): Promise<Subscriber[]>;
  /** Renewals found for this customer whose decision is still open (`nextCheckAtMs !== null`), in any order. */
  undecidedPending(account: ProviderAccount, customerId: string): Promise<PendingPayment[]>;
}

export interface RecurringItem {
  id: string;
  description: string | null;
  status: RecurringStatus;
  providerStatus: number | null;
  amountMinor: number | null;
  quantity: number | null;
  currency: string | null;
  dateStart: string | null;
}

export interface SubscriptionPolicy {
  graceDays: number;
  endUnpaidAfterDays: number;
  requestTimeoutMs: number;
  maxRunMs: number;
}

type OrderResult<T> = ProviderResult<T, 'not_sent' | 'unauthorized' | 'invalid_request' | 'unknown_outcome'>;

export interface SubscriptionProvider {
  /** One send only. Preserve the provider's evidence on an unknown outcome. */
  createOrder(terms: OrderTerms, item: Plan['item']): Promise<OrderResult<{ recurringItemId: string }>>;
  cancelOrder(recurringItemId: string, customerId: string): Promise<OrderResult<Record<string, string>>>;
  /** Return all items. An incomplete read cannot prove a unique reference. */
  listOrders(customerId: string): Promise<ReadResult<RecurringItem[]>>;
  activePaymentMethod(customerId: string): Promise<ReadResult<string | null>>;
  listPayments(fromMs: number, throughMs: number): Promise<ReadResult<Listing<RenewalRow>>>;
  getPayment(pending: PendingPayment): Promise<ReadResult<RenewalLookup>>;
}

export type GrantResult = 'granted' | 'blocked' | 'superseded';
export type SubscriptionTask =
  | { kind: 'period_paid'; subjectId: string; sequence: number; period: number; paymentKey: string; plan: Plan }
  | { kind: 'entitlement'; subjectId: string; sequence: number; version: number; entitledUntilMs: number }
  | { kind: 'provider_quiet'; subjectId: string };

type Delivery<K> = Extract<SubscriptionTask, { kind: K }> & { key: string };

export interface SubscriptionHandlers {
  /** Replay a prior grant first. Atomically check erasure, reversal by paymentKey and grant order. */
  periodPaid(task: Delivery<'period_paid'>): Promise<GrantResult>;
  /** Apply only newer (sequence, version) pairs to non-erased subjects. */
  entitlement(task: Delivery<'entitlement'>): Promise<void>;
  providerQuiet(task: Delivery<'provider_quiet'>): Promise<void>;
}
