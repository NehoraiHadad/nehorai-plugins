import {
  checkSubscriber,
  decideCheckout,
  openSubscription,
  orderAnswer,
  scanPayments,
  startScan,
  type PaymentFact,
  type ProviderAttempt,
  type RecurringItem,
  type RenewalRow,
  type Subscriber,
  type SubscriberRead,
} from '../src/core/index.js';
import { providerOk } from '../src/types/provider-result.js';
import { account, listed } from './runtime-fixture.js';

export const now = Date.parse('2026-01-15T06:00:00Z');
export const feb = Date.parse('2026-02-14T22:00:00Z');
export const policy = { graceDays: 3, endUnpaidAfterDays: 10, requestTimeoutMs: 5000, maxRunMs: 60000 };
export const input = {
  subjectId: 'buyer',
  app: 'app',
  account,
  plan: { planId: 'monthly', amountMinor: 500, currency: 'ILS', item: { name: 'Monthly' }, details: {} },
  orderId: 'first',
  validForMs: 3600000,
  subscriber: null,
  nowMs: now,
  salesEnabled: true,
};
export const row = (at = feb, id = '2'): RenewalRow => ({
  ...listed(id),
  payment: { ...listed(id).payment, date: new Date(at).toISOString(), customerId: 'c', paymentMethodId: 'card' },
  recurringItemIds: ['r'],
  reference: null,
});
export const item: RecurringItem = {
  id: 'r',
  description: 'app:sub:buyer.1',
  status: 'active',
  providerStatus: 0,
  amountMinor: 500,
  currency: 'ILS',
  quantity: 1,
  dateStart: '2026-02-14T22:00:00Z',
};

export function activate(method: string | null = 'card') {
  const opened = openSubscription(input)!;
  const first = row(now, '1');
  first.payment.paymentMethodId = method;
  const paid = decideCheckout(opened.checkout, { status: 'read', readAtMs: now, complete: true, payments: [first] }, now);
  const read: SubscriberRead = {
    checkouts: [paid.checkout],
    facts: paid.writes.filter((r): r is PaymentFact => r.type === 'payment'),
    orders: [],
    attempts: [],
    quietEmitted: false,
    // A complete payment list far in the future: unit tests of orders decide non-payment by time alone.
    payments: { completeThroughMs: Number.MAX_SAFE_INTEGER, nextListAtMs: Number.MAX_SAFE_INTEGER, undecidedSequences: [] },
  };
  const result = checkSubscriber(opened.subscriber, read, now, policy);
  if (result.attempt) read.attempts.push(result.attempt);
  return { ...result, read, opened };
}

export function live() {
  const { subscriber, attempt, read } = activate();
  const result = orderAnswer(subscriber, attempt!, providerOk({ recurringItemId: 'r' }), now, policy);
  read.attempts = result.writes.filter((r): r is ProviderAttempt => r.type === 'attempt');
  return { ...result, read };
}

export function recheck(subscriber: Subscriber, read: SubscriberRead, items: RecurringItem[], at = now + 1) {
  return checkSubscriber(subscriber, { ...read, orders: [{ customerId: 'c', items, readAtMs: at }] }, at, policy);
}

export function pending(s: Subscriber, r = row()) {
  const decision = scanPayments(startScan(account, now), { items: [r], complete: true }, [s], [], feb);
  return decision.writes.find((p) => p.type === 'pending')!;
}
