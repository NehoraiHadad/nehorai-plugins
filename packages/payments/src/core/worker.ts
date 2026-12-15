import { v4 as uuid } from 'uuid';
import { providerError, type ReadResult } from '../types/provider-result.js';
import type { CheckoutObservation } from './decide.js';
import { canSendCreate, checkSubscriber, orderAnswer, type OrderRead } from './orders.js';
import { decidePayment } from './renewal.js';
import { paymentKey, type Checkout, type JsonObject, type ProviderAccount, type ProviderAttempt } from './records.js';
import { scanPayments, scanWindows, startScan } from './scan.js';
import type { PendingPayment, RenewalRow, Subscriber, SubscriptionPolicy, SubscriptionProvider, SubscriptionStorage } from './subscriptions.js';

export interface SubscriptionOptions {
  provider: SubscriptionProvider;
  policy: SubscriptionPolicy;
  account: ProviderAccount;
  salesEnabled: boolean;
}

export async function readProvider<T extends ReadResult<unknown> | CheckoutObservation>(
  storage: SubscriptionStorage,
  account: ProviderAccount,
  now: () => number,
  operation: string,
  terms: JsonObject,
  read: () => Promise<T>
) {
  const attempt: ProviderAttempt = {
    type: 'attempt',
    account,
    id: `${operation}:${uuid()}`,
    version: 1,
    operation,
    terms,
    state: 'sent',
    sentAtMs: now(),
    answeredAtMs: null,
    error: null,
    providerIds: {},
  };
  if (!(await storage.commit([attempt]))) throw new Error(`Could not record ${operation}`);
  const result = await read();
  const ok = 'ok' in result ? result.ok : result.status === 'read';
  await storage.commit([{ ...attempt, version: 2, state: ok ? 'succeeded' : 'failed', answeredAtMs: now() }]);
  return result;
}

export function subscriptionWorker(
  storage: SubscriptionStorage,
  { provider, policy, account }: SubscriptionOptions,
  now: () => number,
  reconcile: (c: Checkout) => Promise<{ checkout: Checkout }>
) {
  const scanId = startScan(account, now()).id;
  const read = <T extends ReadResult<unknown>>(op: string, terms: JsonObject, run: () => Promise<T>) =>
    readProvider(storage, account, now, op, terms, run);

  async function scanAccount() {
    const scan = await storage.get('scan', scanId);
    if (!scan || scan.nextCheckAtMs > now()) return;
    const at = now();
    const items: RenewalRow[] = [];
    let complete = true;
    for (const window of scanWindows(scan, at)) {
      const result = await read('list_payments', window, () => provider.listPayments(window.fromMs, window.throughMs));
      if (result.ok) items.push(...result.value.items);
      if (!result.ok || !result.value.complete) complete = false;
    }
    const customers = [];
    const pending = [];
    for (const id of new Set(items.map((r) => r.payment.customerId))) if (id) customers.push(...(await storage.subscribersByCustomer(account, id)));
    for (const row of items) {
      const p = await storage.get('pending', paymentKey(account, row.payment.paymentId));
      if (p) pending.push(p);
    }
    const decision = scanPayments(scan, { items, complete }, customers, pending, at);
    await storage.commit(decision.writes);
  }

  async function send(subjectId: string, attempt: ProviderAttempt) {
    const current = (await storage.get('subscriber', subjectId))!;
    const sub = current.subscriptions.find((sub) => sub.order?.attemptKeys.at(-1) === attempt.id);
    if (!sub) return;
    const create = attempt.operation === 'create_order';
    if (!create && (sub.order?.state !== 'exists' || sub.order.recurringItemId !== attempt.terms.recurringItemId)) return;
    const answer = create
      ? canSendCreate(current, attempt, now())
        ? await provider.createOrder(sub.order!.terms!, sub.plan.item)
        : providerError('invalid_request', 'Create no longer permitted')
      : await provider.cancelOrder(String(attempt.terms.recurringItemId));
    for (let i = 0; i < 5; i++) {
      const latest = (await storage.get('subscriber', subjectId))!;
      const active = latest.subscriptions.find((s) => s.order?.attemptKeys.at(-1) === attempt.id);
      const stored = await storage.get('attempt', attempt.id);
      if (!active || stored?.state !== 'sent') return;
      const { writes } = orderAnswer(latest, attempt, answer, now(), policy);
      if (await storage.commit(writes)) return;
    }
    throw new Error(`Could not record answer for ${attempt.id}`);
  }

  async function check(s: Subscriber, customer?: string) {
    const checkouts = [],
      facts = [],
      attempts = [];
    const orders: OrderRead[] = [];
    const customers = new Set<string>();
    if (customer) customers.add(customer);
    for (const sub of s.subscriptions) {
      let checkout = (await storage.get('checkout', sub.firstCheckoutId))!;
      let held = false;
      for (const seen of checkout.payments) {
        if (!seen.decision) continue;
        const fact = await storage.get('payment', paymentKey(account, seen.payment.paymentId));
        if (fact) facts.push(fact);
        if (fact?.disposition.status === 'held' && !fact.disposition.hold.resolution) held = true;
      }
      if (held && checkout.nextCheckAtMs === null && !customer) checkout = (await reconcile(checkout)).checkout;
      checkouts.push(checkout);
      const order = sub.order;
      if (!order) continue;
      for (const key of order.attemptKeys) attempts.push((await storage.get('attempt', key))!);
      if (order.nextReadAtMs !== null && order.nextReadAtMs <= now()) customers.add(sub.customerId!);
    }
    for (const customerId of customers) {
      const readAtMs = now();
      const result = await read('list_orders', { customerId }, () => provider.listOrders(customerId));
      if (result.ok) orders.push({ customerId, readAtMs, items: result.value });
    }
    const quietEmitted = !!(await storage.get('effect', `provider_quiet:${s.id}`));
    const decision = checkSubscriber(s, { checkouts, facts, attempts, orders, quietEmitted }, now(), policy);
    if (decision.relistFromMs !== null) {
      const scan = (await storage.get('scan', scanId))!;
      decision.writes.push({
        ...scan,
        version: scan.version + 1,
        completeThroughMs: Math.min(scan.completeThroughMs, decision.relistFromMs),
        nextCheckAtMs: now(),
      });
    }
    if ((await storage.commit(decision.writes)) && decision.attempt) await send(s.id, decision.attempt);
  }

  async function decide(p: PendingPayment) {
    const { customerId } = p;
    const { paymentId } = p.seen.payment;
    let customers = await storage.subscribersByCustomer(account, customerId);
    if (p.recurringItemIds.some((id) => !customers.some((s) => s.subscriptions.some((sub) => sub.order?.recurringItemId === id)))) {
      for (const s of customers) await check(s, customerId);
      customers = await storage.subscribersByCustomer(account, customerId);
    }
    const at = now();
    const result = await read('get_payment', { paymentId }, () => provider.getPayment(p));
    const previous = await storage.get('payment', p.id);
    const writes = decidePayment(p, customers, result.ok ? result.value : null, previous, now(), policy, at);
    await storage.commit(writes);
  }

  async function run(deadline: number, limit: number, errors: Array<{ id: string; message: string }>) {
    async function work(id: string, fn: () => Promise<void>) {
      try {
        await fn();
      } catch (error) {
        errors.push({ id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    await work(scanId, scanAccount);
    for (const s of await storage.dueSubscribers(now(), limit)) {
      if (now() >= deadline) return;
      await work(s.id, () => check(s));
    }
    for (const p of await storage.duePending(now(), limit)) {
      if (now() >= deadline) return;
      await work(p.id, () => decide(p));
    }
  }
  return { run };
}
