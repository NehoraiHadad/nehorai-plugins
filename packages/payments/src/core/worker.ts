import { agreementRunner, type AgreementSource } from './agreement-runner.js';
import { accountId } from './provider.js';
import { pastItem, mustConfirmEnd } from './resume.js';
import { activeBinding, cancelMayHaveArrived, hasUnexpectedOrders, SEND_WITHIN_MS } from './order-review.js';
import { recordAnswer } from './checkout.js';
import { paidAfterAll } from './lifecycle.js';
import { providerError } from '../types/provider-result.js';
import { canSendCreate, checkSubscriber, orderAnswer, type OrderRead, type SubscriberRead } from './orders.js';
import { decidePayment, renewalCandidates } from './renewal.js';
import { paymentKey, type Checkout, type ProviderAccount, type ProviderAttempt } from './records.js';
import { accountOf, sameAccount } from './storage.js';
import { HOUR } from './periods.js';
import { scanPayments, scanWindows, startScan } from './scan.js';
import type { PendingPayment, RenewalRow, Subscriber, SubscriptionPolicy, SubscriptionProvider, SubscriptionStorage } from './subscriptions.js';

/** We bill the saved card through the provider's standing order. */
export interface StandingOrderSource {
  kind?: 'standing_order';
  account: ProviderAccount;
  provider: SubscriptionProvider;
  /** Gates new sales only. Existing subscriptions are followed whatever it says. */
  salesEnabled: boolean;
}
export type SubscriptionSource = StandingOrderSource | AgreementSource;

/** One standing-order account, or every account that sells subscriptions. The first is the default. */
export type SubscriptionOptions = { policy: SubscriptionPolicy } & (
  | (StandingOrderSource & { providers?: never })
  | { providers: readonly SubscriptionSource[]; provider?: never; account?: never; salesEnabled?: never; kind?: never }
);

export const isAgreement = (source: SubscriptionSource): source is AgreementSource => source.kind === 'agreement';

/** Checked once. The same objects are returned, so a changed `salesEnabled` is seen at once. */
export function subscriptionSources(options: SubscriptionOptions, manual: (account: ProviderAccount) => boolean): readonly SubscriptionSource[] {
  const sources: readonly SubscriptionSource[] = options.providers ?? [options];
  if (!sources.length) throw new TypeError('Subscriptions need a provider');
  if (new Set(sources.map((s) => accountId(s.account))).size !== sources.length) throw new TypeError('Duplicate subscription account');
  if (sources.filter((s) => !isAgreement(s)).length > 1) throw new TypeError('Only one standing-order account is supported');
  // A manual account's money is returned by a person. Only the provider itself may bill on it.
  if (sources.some((s) => !isAgreement(s) && manual(s.account))) throw new TypeError('Manual accounts subscribe through agreements only');
  return sources;
}

export function subscriptionWorker(
  storage: SubscriptionStorage,
  sources: readonly SubscriptionSource[],
  policy: SubscriptionPolicy,
  now: () => number,
  reconcile: (c: Checkout) => Promise<{ checkout: Checkout }>,
  onRead?: (account: ProviderAccount) => void
) {
  const agreements = agreementRunner(storage, sources.filter(isAgreement), policy, now, onRead);
  const standing = sources.find((s): s is StandingOrderSource => !isAgreement(s));
  const { check, checkOnReturn, scan, decide } = standingOrders(storage, standing, policy, now, reconcile, onRead);

  async function run(deadline: number, limit: number, errors: Array<{ id: string; message: string }>) {
    async function work(id: string, fn: () => Promise<void>) {
      try {
        await fn();
      } catch (error) {
        errors.push({ id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (scan) await work(scan.id, scan.run);
    for (const s of await storage.dueSubscribers(now(), limit)) {
      if (now() >= deadline) return;
      await work(s.id, async () => {
        const followed = s.subscriptions.some((sub) => sub.agreement);
        try {
          if (followed) await agreements.runDue(s);
        } finally {
          // One agreement that fails must not keep the subscriber's other work waiting.
          await check(followed ? (await storage.get('subscriber', s.id))! : s);
        }
      });
    }
    if (!decide) return;
    for (const p of await storage.duePending(now(), limit)) {
      if (now() >= deadline) return;
      await work(p.id, () => decide(p));
    }
  }
  return { run, checkOnReturn, refreshAgreement: agreements.refresh };
}

function standingOrders(
  storage: SubscriptionStorage,
  source: StandingOrderSource | undefined,
  policy: SubscriptionPolicy,
  now: () => number,
  reconcile: (c: Checkout) => Promise<{ checkout: Checkout }>,
  onRead?: (account: ProviderAccount) => void
) {
  // A runtime that only sells agreements has no standing orders to list, scan or send.
  if (!source) {
    const read = { checkouts: [], facts: [], attempts: [], orders: [], quietEmitted: false, payments: { completeThroughMs: 0, nextListAtMs: 0, undecidedSequences: [] } };
    async function prepare(s: Subscriber) {
      if (s.subscriptions.some((sub) => !sub.agreement)) throw new Error(`No standing-order provider for ${s.id}`);
      const quietEmitted = !!(await storage.get('effect', `provider_quiet:${s.id}`));
      return checkSubscriber(s, { ...read, quietEmitted }, now(), policy, false);
    }
    return { checkOnReturn: prepare, check: async (s: Subscriber) => void (await storage.commit((await prepare(s)).writes)) };
  }
  const { provider, account } = source;
  const scanId = startScan(account, now()).id;

  async function scanAccount() {
    const scan = await storage.get('scan', scanId);
    if (!scan || scan.nextCheckAtMs > now()) return;
    const at = now();
    const items: RenewalRow[] = [];
    let complete = true;
    for (const window of scanWindows(scan, at)) {
      const result = await provider.listPayments(window.fromMs, window.throughMs);
      if (result.ok) {
        items.push(...result.value.items);
        onRead?.(account);
      }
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
    // Keep the cursor and any incomplete-list alert together in the final transaction.
    const rows = decision.writes.filter(w => w.type === 'pending');
    const checkpoint = decision.writes.filter(w => w.type !== 'pending');
    const batchSize = 500 - checkpoint.length;
    let offset = 0;
    while (rows.length - offset > batchSize) {
      if (!(await storage.commit(rows.slice(offset, offset + batchSize)))) return;
      offset += batchSize;
    }
    await storage.commit([...rows.slice(offset), ...checkpoint]);
  }

  async function send(subjectId: string, attempt: ProviderAttempt) {
    const current = (await storage.get('subscriber', subjectId))!;
    const sub = current.subscriptions.find((sub) => sub.order?.attemptKeys.at(-1) === attempt.id);
    if (!sub) return;
    const create = attempt.operation === 'create_order';
    if (!create && (!sub.order || !activeBinding(sub.order) || sub.order.recurringItemId !== attempt.terms.recurringItemId)) return;
    if (!create && paidAfterAll(current, sub)) {
      // A renewal was found after the unpaid stop was recorded. Nothing was sent, so the stop is taken back.
      const earlier = await Promise.all(sub.order!.attemptKeys.filter((id) => id !== attempt.id).map(async (id) => (await storage.get('attempt', id))!));
      if (!cancelMayHaveArrived(sub.order!, earlier, policy)) {
        await storage.commit([recordAnswer(attempt, providerError('not_sent', 'A renewal was found'), now())]);
        return check((await storage.get('subscriber', subjectId))!);
      }
    }
    const answer = create
      ? canSendCreate(current, attempt, now())
        ? await provider.createOrder(sub.order!.terms!, sub.plan.item)
        : providerError('invalid_request', 'Create no longer permitted')
      : now() < attempt.sentAtMs + SEND_WITHIN_MS
        ? await provider.cancelOrder(String(attempt.terms.recurringItemId), sub.order!.terms!.customerId)
        : providerError('not_sent', 'Too late to send');
    for (let i = 0; i < 5; i++) {
      const latest = (await storage.get('subscriber', subjectId))!;
      const active = latest.subscriptions.find((s) => s.order?.attemptKeys.at(-1) === attempt.id);
      const stored = await storage.get('attempt', attempt.id);
      // A list may have inferred success and even started a cancellation meanwhile.
      if (!stored) return;
      const authoritative = create && answer.ok;
      const past = latest.subscriptions.some(sub => sub.pastOrders?.some(o => o.attemptKeys.includes(attempt.id)));
      if (!past && !authoritative && (!active || stored.state !== 'sent')) return;
      const { writes } = orderAnswer(latest, stored, answer, now(), policy);
      if (await storage.commit(writes)) return;
    }
    throw new Error(`Could not record answer for ${attempt.id}`);
  }

  async function prepare(s: Subscriber, sendOrders: boolean, customer?: string) {
    const checkouts = [],
      facts = [],
      attempts = [];
    const orders: OrderRead[] = [];
    const customers = new Set<string>();
    if (customer) customers.add(customer);
    const reviewUnexpected = hasUnexpectedOrders(s);
    for (const sub of s.subscriptions) {
      if (sub.agreement) continue;
      const ours = sameAccount(accountOf(s, sub), account);
      if (ours && reviewUnexpected && sub.customerId) customers.add(sub.customerId);
      let checkout = (await storage.get('checkout', sub.firstCheckoutId))!;
      let held = false;
      for (const seen of checkout.payments) {
        if (!seen.decision) continue;
        const fact = await storage.get('payment', paymentKey(checkout.account, seen.payment.paymentId));
        if (fact) facts.push(fact);
        if (fact?.disposition.status === 'held' && !fact.disposition.hold.resolution) held = true;
      }
      if (held && checkout.nextCheckAtMs === null && !customer) checkout = (await reconcile(checkout)).checkout;
      checkouts.push(checkout);
      const order = sub.order;
      if (!order || !ours) continue;
      for (const key of order.attemptKeys) attempts.push((await storage.get('attempt', key))!);
      if (sub.pastOrders?.some(o => o.observedIds?.length)) customers.add(sub.customerId!);
      const verifyCancel = order.state === 'unresolved' && order.retryAtMs !== null && order.retryAtMs <= now();
      if (verifyCancel || mustConfirmEnd(sub) || (order.nextReadAtMs !== null && order.nextReadAtMs <= now())) customers.add(sub.customerId!);
    }
    for (const customerId of customers) {
      const readAtMs = now();
      const result = await provider.listOrders(customerId);
      if (result.ok) {
        orders.push({ customerId, readAtMs, items: result.value });
        onRead?.(account);
      }
    }
    const quietEmitted = !!(await storage.get('effect', `provider_quiet:${s.id}`));
    // Subscribing creates the scan; a subject erased before ever subscribing has none.
    const scan = await storage.get('scan', scanId);
    const undecidedSequences = new Set<number>();
    for (const customerId of new Set(s.subscriptions.flatMap((sub) => (sub.customerId && sameAccount(accountOf(s, sub), account) ? [sub.customerId] : [])))) {
      for (const p of await storage.undecidedPending(account, customerId)) {
        for (const { sub } of renewalCandidates([s], p)) undecidedSequences.add(sub.sequence);
      }
    }
    const listed = scan
      ? { completeThroughMs: scan.completeThroughMs, nextListAtMs: scan.nextCheckAtMs }
      : { completeThroughMs: Number.NEGATIVE_INFINITY, nextListAtMs: now() + HOUR };
    const payments = { ...listed, undecidedSequences: [...undecidedSequences] };
    const read: SubscriberRead = { checkouts, facts, attempts, orders, quietEmitted, payments };
    let decision = checkSubscriber(s, read, now(), policy, sendOrders);
    // Preview the observation before reading a card. Only the final decision is committed.
    const { methodCustomerId: customerId } = decision;
    if (sendOrders && customerId) {
      const result = await provider.activePaymentMethod(customerId);
      if (result.ok) {
        onRead?.(account);
        read.activeMethod = { customerId, id: result.value };
      }
      decision = checkSubscriber(s, read, now(), policy, sendOrders);
    }
    if (decision.relistFromMs !== null) {
      decision.writes.push({
        ...scan!,
        version: scan!.version + 1,
        completeThroughMs: Math.min(scan!.completeThroughMs, decision.relistFromMs),
        nextCheckAtMs: now(),
      });
    }
    return decision;
  }

  async function check(s: Subscriber, customer?: string) {
    const decision = await prepare(s, true, customer);
    if ((await storage.commit(decision.writes)) && decision.attempt) await send(s.id, decision.attempt);
  }

  async function decide(p: PendingPayment) {
    const { customerId } = p;
    let customers = await storage.subscribersByCustomer(account, customerId);
    if (p.recurringItemIds.some((id) => !customers.some((s) => s.subscriptions.some((sub) => sub.order?.recurringItemId === id || pastItem(sub, id))))) {
      for (const s of customers) await check(s, customerId);
      customers = await storage.subscribersByCustomer(account, customerId);
    }
    const at = now();
    const result = await provider.getPayment(p);
    if (result.ok) onRead?.(account);
    const previous = await storage.get('payment', p.id);
    const writes = decidePayment(p, customers, result.ok ? result.value : null, previous, now(), policy, at);
    await storage.commit(writes);
  }

  return { check, decide, scan: { id: scanId, run: scanAccount }, checkOnReturn: (s: Subscriber) => prepare(s, false) };
}
