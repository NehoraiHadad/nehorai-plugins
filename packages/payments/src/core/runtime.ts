import { cancelFirst, due, edit, owe, openSubscription, requestCancel, requestErasure, resolveOwed } from './lifecycle.js';
import { admitHeld, type Override } from './renewal.js';
import { startScan } from './scan.js';
import { readProvider, subscriptionWorker, type SubscriptionOptions } from './worker.js';
import type { GrantResult, Plan, SubscriptionHandlers, SubscriptionStorage } from './subscriptions.js';
import { cancelCheckout, openCheckout, recordPage, type OpenCheckoutDecision, type OpenCheckoutInput } from './checkout.js';
import { claimCheckout, decideCheckout, hasUndecidedPayment, type CheckoutPolicy } from './decide.js';
import { claimEffect, completeEffect, failEffect, newEffect, type EffectHandlers } from './effects.js';
import type { CheckoutProvider } from './provider.js';
import { parseCheckoutReference, paymentKey, type Checkout, type Effect, type Hold, type PaymentsRecord } from './records.js';
import { paymentsRecordedElsewhere, type PaymentsStorage } from './storage.js';

interface CommonOptions<Page> {
  app: string;
  provider: CheckoutProvider<Page>;
  handlers: EffectHandlers;
  policy?: CheckoutPolicy;
  now?: () => number;
}

export type PaymentsOptions<Page> = CommonOptions<Page> &
  (
    | { storage: PaymentsStorage; subscriptions?: never; subscriptionHandlers?: never }
    | { storage: SubscriptionStorage; subscriptions: SubscriptionOptions; subscriptionHandlers: SubscriptionHandlers }
  );

export type StartCheckoutInput<Page> = Pick<OpenCheckoutInput, 'account' | 'order' | 'validForMs'> & { page: Page };
export type StartCheckoutResult =
  { status: 'redirect'; url: string } | { status: 'already_paid' | 'checking' | 'closed' | 'order_changed' | 'could_not_open' };

export interface Settlement {
  checkout: Checkout;
  /** The winning grant finished, including when another worker delivered it. */
  fulfilled: boolean;
}

/** What one run of the sweep did. The caller logs `errors`: each item stays due and is tried again. */
export interface DueRun {
  checkouts: number;
  effects: number;
  errors: Array<{ id: string; message: string }>;
}

export type ResolveHoldInput = Omit<NonNullable<Hold['resolution']>, 'atMs'> & { paymentKey: string; period?: number; override?: Override };

const MAX_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function assertNever(task: never): never {
  throw new TypeError('Unknown payment effect');
}

export function createPayments<Page>(options: PaymentsOptions<Page>) {
  const { app, storage, provider, handlers, policy, subscriptions, subscriptionHandlers, now = Date.now } = options;

  async function runEffect(effect: Effect) {
    const claim = claimEffect(effect, now(), LEASE_MS);
    if (!claim || !(await storage.commit(claim.writes))) return 'skipped';

    const { id: key, task } = claim.effect;
    let result: GrantResult | null = null;
    try {
      switch (task.kind) {
        case 'alert':
          await handlers.alert({ ...task.alert, key });
          break;
        case 'fulfil': {
          const { checkoutId, order, account, payment } = task;
          if (order.kind !== 'subscription_first') await handlers.fulfil({ key, checkoutId, order, account, payment });
          break;
        }
        case 'close': {
          const { checkoutId, order, reason } = task;
          await handlers.close?.({ key, checkoutId, order, reason });
          break;
        }
        case 'period_paid':
          result = await subscriptionHandlers!.periodPaid({ ...task, key });
          break;
        case 'entitlement':
          await subscriptionHandlers!.entitlement({ ...task, key });
          break;
        case 'provider_quiet':
          await subscriptionHandlers!.providerQuiet({ ...task, key });
          break;
        default:
          assertNever(task);
      }
    } catch (error) {
      await storage.commit([failEffect(claim.effect, messageOf(error), now())]);
      return { failed: messageOf(error) };
    }
    // A lost commit answer must never turn a successful handler into a failed one.
    const writes: PaymentsRecord[] = [completeEffect(claim.effect, now(), result)];
    if (task.kind === 'fulfil' && task.order.kind === 'subscription_first') {
      const { subscriber } = edit((await storage.get('subscriber', task.order.subjectId))!);
      due(subscriber, now());
      writes.push(subscriber);
    }
    if (task.kind === 'period_paid' && (result === 'blocked' || result === 'superseded')) {
      const { subscriber } = edit((await storage.get('subscriber', task.subjectId))!);
      owe(subscriber, task.paymentKey, result === 'blocked' ? 'refund' : result, result, now());
      writes.push(subscriber);
    }
    return (await storage.commit(writes)) ? 'done' : 'skipped';
  }

  async function reconcile(checkout: Checkout) {
    const observation =
      options.subscriptions && checkout.order.kind === 'subscription_first'
        ? await readProvider(options.storage, checkout.account, now, 'observe', { checkoutId: checkout.id }, () => provider.observe(checkout))
        : await provider.observe(checkout);
    const recordedElsewhere: string[] = [];
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const decision = decideCheckout(checkout, observation, now(), { policy, recordedElsewhere });
      if (await storage.commit(decision.writes)) return decision;
      checkout = await readCheckout(checkout.id);
      recordedElsewhere.push(...(await paymentsRecordedElsewhere(storage, decision)));
    }
    throw new Error(`Could not settle ${checkout.id} after ${MAX_ATTEMPTS} attempts`);
  }

  async function readCheckout(id: string) {
    const checkout = await storage.get('checkout', id);
    if (!checkout) throw new Error(`Missing checkout ${id}`);
    return checkout;
  }

  async function settleCheckout(before: Checkout) {
    const { checkout, writes } = await reconcile(before);
    for (const record of writes) if (record.type === 'effect') await runEffect(record);
    return checkout;
  }

  async function settle(checkoutId: string): Promise<Settlement | null> {
    const before = await storage.get('checkout', checkoutId);
    if (!before) return null;
    const checkout = await settleCheckout(before);
    const id = checkout.winningPaymentId;
    if (checkout.order.kind === 'subscription_first') {
      const effect = id === null ? null : await storage.get('effect', `period_paid:${paymentKey(checkout.account, id)}`);
      return { checkout, fulfilled: effect?.result === 'granted' };
    }
    const effect = id === null ? null : await storage.get('effect', `fulfil:${paymentKey(checkout.account, id)}`);
    return { checkout, fulfilled: effect !== null && effect.doneAtMs !== null };
  }

  async function settleReference(reference: unknown) {
    const id = parseCheckoutReference(app, reference);
    return id === null ? null : settle(id);
  }

  async function startCheckout({ order, account, validForMs, page }: StartCheckoutInput<Page>): Promise<StartCheckoutResult> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      let latest = await storage.latestCheckout(order.id);
      if (latest && (latest.state === 'open' || latest.state === 'opening' || latest.closedReason === 'unpaid' || hasUndecidedPayment(latest))) {
        latest = await settleCheckout(latest);
        if (latest.closedReason === 'superseded') continue;
      }
      const decision = openCheckout({ app, account, order, validForMs, latest, policy, nowMs: now() });
      if (decision.status === 'reuse') return { status: 'redirect', url: decision.url };
      if (decision.status === 'refused') {
        const { reason } = decision;
        return { status: reason === 'not_settled' ? 'checking' : reason === 'order_closed' ? 'closed' : reason };
      }
      if (await storage.commit(decision.writes)) return openPage(decision, page);
    }
    throw new Error(`Could not start checkout for ${order.id}`);
  }

  async function openPage(opened: Extract<OpenCheckoutDecision, { status: 'open' }>, page: Page): Promise<StartCheckoutResult> {
    let { checkout } = opened;
    const answer = await provider.openPage(checkout, page);
    // Another lookup may have won while the answer was in flight. Never ask for this page twice.
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const { url, writes } = recordPage(checkout, opened.attempt, answer, now());
      if (await storage.commit(writes)) {
        if (url !== null) return { status: 'redirect', url };
        if (checkout.state === 'paid') return { status: 'already_paid' };
        if (hasUndecidedPayment(checkout) || checkout.closedReason === 'superseded') return { status: 'checking' };
        return { status: checkout.state === 'closed' ? 'closed' : 'could_not_open' };
      }
      checkout = await readCheckout(checkout.id);
    }
    throw new Error(`Could not record page for ${checkout.id}`);
  }

  async function cancel(orderId: string): Promise<'canceled' | 'already_closed' | 'already_paid' | 'not_settled'> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const latest = await storage.latestCheckout(orderId);
      if (!latest) return 'already_closed';
      const checkout = await settleCheckout(latest);
      if (checkout.closedReason === 'superseded') continue;
      const decision = cancelCheckout(checkout, now());
      if (decision.status === 'refused') return decision.reason;
      if (decision.status === 'already_closed' || (await storage.commit(decision.writes))) return decision.status;
    }
    throw new Error(`Could not cancel ${orderId}`);
  }

  /** The deadline is absolute. Finish each claim we start, taking at most limit from each queue. */
  async function runDue({ deadlineMs, limit }: { deadlineMs: number; limit: number }): Promise<DueRun> {
    const run: DueRun = { checkouts: 0, effects: 0, errors: [] };
    if (now() >= deadlineMs || limit <= 0) return run;
    for (const checkout of await storage.dueCheckouts(now(), limit)) {
      if (now() >= deadlineMs) return run;
      try {
        const claim = claimCheckout(checkout, now(), LEASE_MS);
        if (!claim || !(await storage.commit([claim]))) continue;
        await reconcile(claim);
        run.checkouts++;
      } catch (error) {
        run.errors.push({ id: checkout.id, message: messageOf(error) });
      }
    }
    if (now() >= deadlineMs) return run;
    if (options.subscriptions) {
      const worker = subscriptionWorker(options.storage, options.subscriptions, now, reconcile);
      await worker.run(deadlineMs, limit, run.errors);
    }
    for (const effect of await storage.dueEffects(now(), limit)) {
      if (now() >= deadlineMs) break;
      try {
        const result = await runEffect(effect);
        if (result === 'done') run.effects++;
        if (typeof result === 'object') run.errors.push({ id: effect.id, message: result.failed });
      } catch (error) {
        run.errors.push({ id: effect.id, message: messageOf(error) });
      }
    }
    return run;
  }

  /**
   * Record a person's decision once. 'refunded' means they already refunded at the provider.
   * Returns false if there is no open hold or the order cannot be fulfilled from this checkout.
   */
  async function resolveHold({ paymentKey: id, action, by, note, period, override }: ResolveHoldInput): Promise<boolean> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const fact = await storage.get('payment', id);
      if (fact?.disposition.status !== 'held' || fact.disposition.hold.resolution !== null) return false;
      const atMs = now();
      const hold = { ...fact.disposition.hold, resolution: { action, by, note, atMs } };
      const writes: PaymentsRecord[] = [{ ...fact, version: fact.version + 1, disposition: { status: 'held', hold } }];
      if (action === 'refunded' && fact.subscription) {
        const subscriber = await storage.get('subscriber', fact.subscription.subjectId);
        const change = subscriber && resolveOwed(subscriber, id, 'refund', { by, note, atMs });
        if (change) writes.push(...change.writes);
      }
      if (action === 'fulfilled') {
        const { checkoutId, payment, account } = fact;
        if (checkoutId === null) {
          if (!subscriptions || !fact.subscription || period === undefined || !override) return false;
          const subscriber = await storage.get('subscriber', fact.subscription.subjectId);
          if (!subscriber) return false;
          const admission = admitHeld(subscriber, fact, period, override, hold.resolution, subscriptions.policy);
          if (!admission) return false;
          if (await storage.commit(admission)) return true;
          continue;
        }
        const checkout = await storage.get('checkout', checkoutId);
        if (!checkout || checkout.order.kind === 'subscription_first' || checkout.state === 'paid' || checkout.closedReason === 'superseded')
          return false;
        // Compete on the checkout too: two different holds cannot both win the order.
        writes.push(
          { ...checkout, version: checkout.version + 1, state: 'paid', closedReason: null, winningPaymentId: payment.paymentId, updatedAtMs: atMs },
          newEffect(`fulfil:${id}`, { kind: 'fulfil', checkoutId, order: checkout.order, account, payment }, atMs)
        );
      }
      if (await storage.commit(writes)) return true;
    }
    throw new Error(`Could not resolve hold ${id}`);
  }

  async function subscribe(input: { subjectId: string; orderId: string; plan: Plan; validForMs: number; page: Page }) {
    if (!subscriptions) throw new Error('Subscriptions disabled');
    const { account, salesEnabled } = subscriptions;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const subscriber = await storage.get('subscriber', input.subjectId);
      const decision = openSubscription({ ...input, subscriber, app, policy, nowMs: now(), account, salesEnabled });
      if (!decision) return null;
      const scan = startScan(account, now());
      if (!(await storage.get('scan', scan.id))) decision.writes.push(scan);
      if (await storage.commit(decision.writes)) return openPage(decision, { ...input.page, saveCard: true });
      if (await storage.get('checkout', decision.checkout.id)) return null;
    }
    throw new Error(`Could not subscribe ${input.subjectId}`);
  }

  async function stop(subjectId: string, cancel?: { sequence: number; by: 'user' | 'admin'; reason: string }) {
    if (!subscriptions) throw new Error('Subscriptions disabled');
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const subscriber = await storage.get('subscriber', subjectId);
      const change = cancel
        ? subscriber && requestCancel(subscriber, cancel.sequence, cancel.by, cancel.reason, now(), subscriptions.policy)
        : requestErasure({ subjectId, app, account: subscriptions.account, subscriber, nowMs: now() }, subscriptions.policy);
      if (!change) return false;
      // Compete with settlement on the checkout itself. An undecided payment still needs the sweep.
      const first = change.subscriber.subscriptions.at(-1);
      if (first?.status === 'awaiting_first_payment' && first.stop) {
        cancelFirst(change, await readCheckout(first.firstCheckoutId), first.stop.atMs);
      }
      if (await storage.commit(change.writes)) return true;
    }
    throw new Error(`Could not stop subscriptions for ${subjectId}`);
  }

  return {
    startCheckout,
    settle,
    settleReference,
    cancel,
    runDue,
    resolveHold,
    subscribe,
    requestCancel: (subjectId: string, sequence: number, by: 'user' | 'admin', reason: string) => stop(subjectId, { sequence, by, reason }),
    requestErasure: (subjectId: string) => stop(subjectId),
  };
}
