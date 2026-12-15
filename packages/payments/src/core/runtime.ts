import { cancelCheckout, openCheckout, recordPage, type OpenCheckoutDecision, type OpenCheckoutInput } from './checkout.js';
import { claimCheckout, decideCheckout, hasUndecidedPayment, type CheckoutPolicy } from './decide.js';
import { claimEffect, completeEffect, failEffect, newEffect, type EffectHandlers } from './effects.js';
import type { CheckoutProvider } from './provider.js';
import { parseCheckoutReference, paymentKey, type Checkout, type Effect, type Hold, type PaymentsRecord } from './records.js';
import { paymentsRecordedElsewhere, type PaymentsStorage } from './storage.js';

export interface PaymentsOptions<Page> {
  app: string;
  storage: PaymentsStorage;
  provider: CheckoutProvider<Page>;
  handlers: EffectHandlers;
  policy?: CheckoutPolicy;
  now?: () => number;
}

export type StartCheckoutInput<Page> = Pick<OpenCheckoutInput, 'account' | 'order' | 'validForMs'> & { page: Page };
export type StartCheckoutResult =
  | { status: 'redirect'; url: string }
  | { status: 'already_paid' | 'checking' | 'closed' | 'order_changed' | 'could_not_open' };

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

export type ResolveHoldInput = Omit<NonNullable<Hold['resolution']>, 'atMs'> & { paymentKey: string };

const MAX_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createPayments<Page>({ app, storage, provider, handlers, policy, now = Date.now }: PaymentsOptions<Page>) {
  async function runEffect(effect: Effect) {
    const claim = claimEffect(effect, now(), LEASE_MS);
    if (!claim || !(await storage.commit(claim.writes))) return 'skipped';

    const { id: key, task } = claim.effect;
    try {
      if (task.kind === 'alert') await handlers.alert({ ...task.alert, key });
      else if (task.kind === 'fulfil') {
        const { checkoutId, order, account, payment } = task;
        await handlers.fulfil({ key, checkoutId, order, account, payment });
      } else {
        const { checkoutId, order, reason } = task;
        await handlers.close?.({ key, checkoutId, order, reason });
      }
    } catch (error) {
      await storage.commit([failEffect(claim.effect, messageOf(error), now())]);
      return { failed: messageOf(error) };
    }
    // A lost commit answer must never turn a successful handler into a failed one.
    return (await storage.commit([completeEffect(claim.effect, now())])) ? 'done' : 'skipped';
  }

  async function reconcile(checkout: Checkout) {
    const observation = await provider.observe(checkout);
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
  async function resolveHold({ paymentKey: id, action, by, note }: ResolveHoldInput): Promise<boolean> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const fact = await storage.get('payment', id);
      if (fact?.disposition.status !== 'held' || fact.disposition.hold.resolution !== null) return false;
      const atMs = now();
      const hold = { ...fact.disposition.hold, resolution: { action, by, note, atMs } };
      const writes: PaymentsRecord[] = [{ ...fact, version: fact.version + 1, disposition: { status: 'held', hold } }];
      if (action === 'fulfilled') {
        const { checkoutId, payment, account } = fact;
        if (checkoutId === null) return false;
        const checkout = await storage.get('checkout', checkoutId);
        if (!checkout || checkout.state === 'paid' || checkout.closedReason === 'superseded') return false;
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

  return { startCheckout, settle, settleReference, cancel, runDue, resolveHold };
}
