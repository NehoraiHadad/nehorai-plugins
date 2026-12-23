import { lastDeliveryId, nameAgreement, newAgreement, recordAgreementPage, resolveSale, saleDelivered, saleMayBeGranted, saleOf, stopFirstPage } from './agreements.js';
import { attention } from './attention.js';
import { accepted, available, checkoutRefusal, type HoldResult } from './holds.js';
import { closeUndelivered, finishBlocked, reportLateDelivery } from './delivery.js';
import { manualRefunds, remindOperators } from './refunds.js';
import { fullyReversed, normalizePayment, readPayment, type RefundHandlers } from './reversals.js';
import { cancelFirst, due, edit, owe, openSubscription, requestCancel, requestResume, requestErasure, resolveOrder, resolveOwed, stoppedAtMs, type Change } from './lifecycle.js';
import { settlementState, type Settlement } from './settlement.js';
import { retryOrder } from './orders.js';
import { admitHeld, type Override } from './renewal.js';
import { startScan } from './scan.js';
import { isAgreement, subscriptionSources, subscriptionWorker, type SubscriptionOptions } from './worker.js';
import { periodEnd } from './periods.js';
import type { GrantResult, Owed, Plan, Subscriber, SubscriptionHandlers, SubscriptionStorage } from './subscriptions.js';
import { canonical, cancelCheckout, openCheckout, recordPage, type OpenCheckoutDecision, type OpenCheckoutInput } from './checkout.js';
import { sweepCheckouts } from './checkout-sweep.js';
import { checkoutRegistry } from './registry.js';
import { evidenceDesk } from './evidence.js';
import { captureApproved, capturePending, recoverCapture } from './capture.js';
import { refusalAlert } from './provider-activity.js';
import type { CheckoutPolicy } from './checkout-schedule.js';
import { type CheckoutObservation, decideCheckout, factsOf, hasUndecidedPayment } from './decide.js';
import { identifyAlert, alertEffect, claimEffect, completeEffect, failEffect, newEffect, type EffectHandlers } from './effects.js';
import { accountId, type CheckoutProvider } from './provider.js';
import { parseCheckoutReference, paymentKey, type Checkout, type ProviderAccount, type Effect, type Hold, type PaymentFact, type PaymentsRecord } from './records.js';
import { outbox, type Outbox } from './outbox.js';
import { paymentsRecordedElsewhere, type PaymentsStorage, type GrantReader } from './storage.js';

interface CommonOptions {
  app: string;
  handlers: EffectHandlers;
  refunds?: RefundHandlers;
  policy?: CheckoutPolicy;
  /** Defaults to 100 days for providers with keepAlive. Set false to disable it. */
  keepAliveAfterMs?: number | false;
  now?: () => number;
}

export type PaymentsOptions<Page> = CommonOptions &
  ({ provider: CheckoutProvider<Page>; providers?: never } | { providers: readonly CheckoutProvider<Page>[]; provider?: never }) &
  (
    | { storage: PaymentsStorage; subscriptions?: never; subscriptionHandlers?: never }
    | { storage: SubscriptionStorage; subscriptions: SubscriptionOptions; subscriptionHandlers: SubscriptionHandlers }
  );

export type StartCheckoutInput<Page> = Pick<OpenCheckoutInput, 'account' | 'order' | 'validForMs'> & { page: Page };
export type StartCheckoutResult =
  { status: 'redirect'; url: string } | { status: 'already_paid' | 'checking' | 'closed' | 'order_changed' | 'could_not_open' };

export type SubscribeResult = StartCheckoutResult | { status: 'already_subscribed' | 'unavailable' };

/** What one run of the sweep did. The caller logs `errors`: each item stays due and is tried again. */
export interface DueRun {
  checkouts: number;
  effects: number;
  errors: Array<{ id: string; message: string }>;
}

export type OwedResult = { ok: true } | { ok: false; reason: 'unavailable' };

export type ResolveHoldInput = Omit<NonNullable<Hold['resolution']>, 'atMs' | 'action'> & {
  action: 'fulfilled' | 'dismissed';
  paymentKey: string;
  period?: number;
  override?: Override;
};

const MAX_ATTEMPTS = 5;
const LEASE_MS = 5 * 60_000;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function assertNever(task: never): never {
  throw new TypeError('Unknown payment effect');
}

export function createPayments<Page>(options: PaymentsOptions<Page>) {
  const { app, handlers, policy, subscriptions, subscriptionHandlers, now = Date.now } = options;

  const { activities, providerFor, lookup, manual } = checkoutRegistry(options, now);
  const hasManual = (options.providers ?? [options.provider]).some((p) => p.capabilities?.manualOnly);
  const sources = subscriptions ? subscriptionSources(subscriptions, manual) : [];
  const sourceOf = (account: ProviderAccount) => sources.find((s) => accountId(s.account) === accountId(account));
  /** Its first page is decided by the agreement's own reads, never as a checkout. */
  const byAgreement = ({ order, account }: Checkout) => {
    const source = order.kind === 'subscription_first' ? sourceOf(account) : undefined;
    return !!source && isAgreement(source);
  };

  /**
   * The runtime over one view of the storage. `runDue` uses the storage itself. Every other call
   * gets its own outbox view, so it can run the effects its own commits created before it returns.
   */
  function bind(storage: PaymentsOptions<Page>['storage'], box?: Outbox) {
    // The same object as options.storage, or a view of it: subscriptions have the wider interface.
    const subscriptionStorage = subscriptions ? (storage as SubscriptionStorage) : undefined;
    const desk = evidenceDesk(storage, now, manual);
    const refunds = manualRefunds(storage, now, !!options.refunds?.reversed, subscriptions?.policy, manual);

    async function reversed(id: string) {
      const fact = await storage.get('payment', id);
      if (!fact) throw Error('Missing payment for delivery');
      return fullyReversed(fact);
    }

    function worker(onRead?: (account: ProviderAccount) => void) {
      if (!subscriptions || !subscriptionStorage) throw new Error('Subscriptions disabled');
      return subscriptionWorker(subscriptionStorage, sources, subscriptions.policy, now, checkout => reconcile(checkout, onRead), onRead);
    }

    async function runEffect(effect: Effect) {
      box?.take(effect.id);
      const claim = claimEffect(effect, now(), LEASE_MS);
      if (!claim || !(await storage.commit(claim.writes))) return 'skipped';

      const { id: key, task } = claim.effect;
      let incomplete = false;
      let blockedReason = 'delivery blocked';
      let result: GrantResult | null = null;
      try {
        switch (task.kind) {
          case 'reversed':
            if (!options.refunds) throw Error('Missing reversal handler');
            incomplete = (await options.refunds.reversed({ ...task, key })) === 'incomplete';
            break;
          case 'alert':
            if (task.alert.reason === 'capture_pending') {
              const attempt = await storage.get('attempt', task.alert.detail);
              if (!attempt || attempt.state === 'failed' || attempt.confirmedAtMs != null) break;
            }
            await handlers.alert({ ...await identifyAlert(storage, task.alert), key });
            break;
          case 'fulfil': {
            const { checkoutId, order, account, payment } = task;
            if (order.kind === 'subscription_first') break;
            const id = paymentKey(account, payment.paymentId);
            const fact = (await storage.get('payment', id))!;
            const d = fact.disposition;
            const closed = manual(account) && (await readCheckout(checkoutId)).readMarkClosed;
            if (closed) blockedReason = 'read_mark_closed';
            if (closed || fullyReversed(fact) || (d.status === 'held' && d.hold.resolution?.action !== 'fulfilled')) {
              result = 'blocked';
            } else {
              const answer = await handlers.fulfil({ key, paymentKey: id, attempt: task.attempt ?? 1, checkoutId, order, account, payment });
              if (answer?.status === 'blocked') {
                result = 'blocked';
                if (answer.reason?.trim()) blockedReason = answer.reason;
              }
            }
            break;
          }
          case 'close': {
            const { checkoutId, order, reason } = task;
            await handlers.close?.({ key, checkoutId, order, reason });
            break;
          }
          case 'period_paid':
            // An order's period was admitted before its delivery, so its refund needs no answer.
            if ((await reversed(task.paymentKey)) && !(await agreementSale(task.paymentKey))) break;
            // Only the app knows whether an earlier try already granted it. It refuses a new grant itself (`canGrant`).
            result = await subscriptionHandlers!.periodPaid({ ...task, key, periodEndMs: await periodEndOf(task), admittedAtMs: effect.createdAtMs });
            if (result === 'blocked' && (await refusedSale(task.paymentKey))) blockedReason = 'money was returned before delivery';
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
      const completed = completeEffect(claim.effect, now(), result);
      if (task.kind === 'period_paid' && (await finishSale(completed, task, result, blockedReason))) return 'done';
      const writes: PaymentsRecord[] = [completed];
      if (task.kind === 'fulfil' && result === 'blocked') await finishBlocked(storage, completed, blockedReason, writes, now());
      if (task.kind === 'reversed' && incomplete) {
        writes.push(
          alertEffect('recovery:' + key, { paymentKey: task.paymentKey, reason: 'recovery_incomplete', checkoutId: null, paymentId: null, detail: task.reversalId }, now())
        );
      }
      if (task.kind === 'fulfil' && task.order.kind === 'subscription_first') {
        const { subscriber } = edit((await storage.get('subscriber', task.order.subjectId))!);
        due(subscriber, now());
        writes.push(subscriber);
      }
      if (task.kind === 'period_paid' && (result === 'blocked' || result === 'superseded')) {
        const change = edit((await storage.get('subscriber', task.subjectId))!);
        const sub = change.subscriber.subscriptions[task.sequence - 1];
        if (!(await reversed(task.paymentKey))) owe(change, sub, task.paymentKey, result === 'blocked' ? 'refund' : result, result, now());
        writes.push(...change.writes);
      }
      if (await storage.commit(writes)) return 'done';
      if (task.kind === 'fulfil' && task.order.kind !== 'subscription_first' && result !== 'blocked')
        await reportLateDelivery(storage, completed, now());
      return 'skipped';
    }

    async function periodEndOf({ subjectId, sequence, period, paymentKey: id }: { subjectId: string; sequence: number; period: number; paymentKey: string }) {
      const end = (await agreementSale(id))?.sale.endMs;
      if (end) return end;
      const sub = (await storage.get('subscriber', subjectId))?.subscriptions[sequence - 1];
      if (!sub?.schedule) throw new Error(`Subscription ${subjectId}#${sequence} has no calendar`);
      return periodEnd(sub.schedule, period);
    }

    async function agreementSale(id: string) {
      const fact = await readPayment(storage, id);
      const found = fact?.subscription && saleOf(await storage.get('subscriber', fact.subscription.subjectId), fact);
      return fact && found ? { ...found, fact } : null;
    }

    /** When the last of the money went back. */
    async function returnedAt(id: string) {
      const booked = await storage.reversalsForPayment(id);
      return Math.max(...booked.filter((r) => r.state === 'proven' || r.state === 'lost').map((r) => r.proof!.effectiveAtMs));
    }

    /** Evidence stored since the sale was admitted. */
    async function refusedSale(id: string) {
      const found = await agreementSale(id);
      return !!found && !found.sale.delivered && !(await saleMayBeGranted(found.fact, storage));
    }

    /** The delivery and what follows from it are one commit. False when it is not an agreement's sale. */
    async function finishSale(completed: Effect, task: { subjectId: string; paymentKey: string }, result: GrantResult | null, detail: string) {
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const found = await agreementSale(task.paymentKey);
        if (!found) return false;
        const returnedAtMs = fullyReversed(found.fact) ? await returnedAt(task.paymentKey) : null;
        const change = saleDelivered((await storage.get('subscriber', task.subjectId))!, found.fact, result, returnedAtMs, detail, now(), subscriptions!.policy);
        if (await storage.commit([completed, ...(change?.writes ?? [])])) return true;
        // Another worker finished this delivery.
        if ((await storage.get('effect', completed.id))?.version !== completed.version - 1) return true;
      }
      throw new Error(`Could not record delivery ${completed.id}`);
    }

    async function agreementOf(checkout: Checkout) {
      const subscriber = await storage.get('subscriber', checkout.order.subjectId);
      const sub = subscriber?.subscriptions.find((s) => s.firstCheckoutId === checkout.id);
      return subscriber && sub?.agreement ? { subscriber, sub, agreement: sub.agreement } : null;
    }

    async function read(c: Checkout): Promise<CheckoutObservation> {
      const provider = providerFor(c.account);
      if (manual(c.account) && !c.page.providerOrderId) return { status: 'unreadable', readAtMs: now() } as const;
      return desk.marked(c, async () => (await provider.observe([c]))(c));
    }

    async function boundCheckout(reference: unknown, account: ProviderAccount, orderId: string) {
      const id = parseCheckoutReference(app, reference);
      const c = id && (await storage.get('checkout', id));
      if (c && orderId && byAgreement(c)) {
        const found = await agreementOf(c);
        return found?.agreement.id === orderId && accountId(c.account) === accountId(account) ? c : null;
      }
      if (!c || !orderId || c.page.providerOrderId !== orderId || accountId(c.account) !== accountId(account)) return null;
      return c;
    }

    async function observeReference(reference: unknown, account: ProviderAccount, orderId: string) {
      const c = await boundCheckout(reference, account, orderId);
      return c ? settle(c.id) : null;
    }

    /**
     * The provider says an agreement under our reference changed. Its id is stored first when our own create
     * answer has not named it. Null when the reference is not ours or already has another agreement.
     */
    async function observeAgreement(reference: unknown, account: ProviderAccount, agreementId: string) {
      const id = parseCheckoutReference(app, reference);
      const c = id && (await storage.get('checkout', id));
      if (!c || !agreementId || !byAgreement(c) || accountId(c.account) !== accountId(account)) return null;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const found = await agreementOf(c);
        if (found?.agreement.id === agreementId) return settle(c.id);
        if (!found || found.agreement.id !== null) return null;
        await storage.commit(nameAgreement(found.subscriber, found.sub.sequence, agreementId, now(), subscriptions!.policy).writes);
      }
      throw new Error(`Could not name the agreement of ${c.id}`);
    }

    async function approveReference(reference: unknown, account: ProviderAccount, orderId: string) {
      const c = await boundCheckout(reference, account, orderId);
      if (!c || byAgreement(c)) return c && settle(c.id);
      await captureApproved(storage, providerFor(c.account), c, now, desk.marked);
      return settle(c.id);
    }

    async function notCaptured(id: string, note: { by: string; note: string }) {
      const c = await readCheckout(id);
      if (!lookup(c.account)?.prepareCapture || !note.by.trim() || !note.note.trim()) return false;
      const attempt = await storage.get('attempt', 'capture:' + id);
      if (!attempt || attempt.state === 'failed' || attempt.confirmedAtMs != null || now() - attempt.sentAtMs < 900000 || c.payments.length)
        return false;
      const obs = await read(c);
      if (obs.status !== 'read' || !obs.complete || obs.payments.length || obs.evidence) {
        await applyObservation(c, obs);
        return false;
      }
      const at = now();
      return storage.commit([
        { ...attempt, version: attempt.version + 1, state: 'failed', cause: 'owner', owner: { ...note, atMs: at }, answeredAtMs: at },
        { ...c, version: c.version + 1, page: { ...c.page, ownerDecidedAtMs: at }, nextCheckAtMs: at },
      ]);
    }

    async function proofContext(key: string, reader: GrantReader = storage) {
      const fact = await reader.get('payment', key);
      if (!fact?.checkoutId || !manual(fact.account)) return null;
      const checkout = await reader.get('checkout', fact.checkoutId);
      if (!checkout || paymentKey(fact.account, fact.payment.paymentId) !== key) return null;
      const orderId = checkout.page.providerOrderId;
      if (!orderId || accountId(checkout.account) !== accountId(fact.account)) return null;
      return { fact, checkout, orderId };
    }

    async function hasReturnEvidence(reader: GrantReader, account: ProviderAccount, orderId: string, captureId: string) {
      const events = await reader.eventsForOrder(account, orderId, captureId);
      return events.some((event) => event.source === 'read' || event.kind !== 'other');
    }

    /**
     * Whether the provider told that this checkout payment's money went back, whoever booked it. The app saves it
     * as the reason of a refusal.
     */
    async function returnReported(key: string, reader: GrantReader = storage) {
      const ctx = await proofContext(key, reader);
      return !!ctx && hasReturnEvidence(reader, ctx.fact.account, ctx.orderId, ctx.fact.payment.paymentId);
    }

    /** The provider's answers already decide these payments, and it tells of a return on no other channel. */
    async function decidedByReads(key: string, reader: GrantReader) {
      const fact = await reader.get('payment', key);
      return fact && !manual(fact.account) ? normalizePayment(fact) : null;
    }

    /** Run again inside the grant transaction. An open mark throws so the caller saves no refusal. */
    async function canGrant(key: string, reader: GrantReader = storage) {
      const plain = await decidedByReads(key, reader);
      if (plain) return plain.succeeded && accepted(plain) && !fullyReversed(plain);
      const renewal = await reader.get('payment', key);
      if (renewal?.subscription && renewal.checkoutId === null) return saleMayBeGranted(normalizePayment(renewal), reader);
      const ctx = await proofContext(key, reader);
      if (!ctx) return false;
      const { fact, orderId, checkout } = ctx;
      if ((await reader.openReadMarks(fact.account, orderId)).length) throw Error('Order read in flight');
      return (
        fact.succeeded &&
        available(fact) &&
        accepted(fact) &&
        checkout.winningPaymentId === fact.payment.paymentId &&
        !checkout.readMarkClosed &&
        !(await hasReturnEvidence(reader, fact.account, orderId, fact.payment.paymentId))
      );
    }

    /** Before a new grant only. False is a refusal. An exception means retry later. */
    async function confirmCapture(key: string) {
      if (await decidedByReads(key, storage)) return canGrant(key);
      const found = await agreementSale(key);
      if (found) {
        if (!(await worker().refreshAgreement(found.fact.subscription!.subjectId, found.sub.sequence))) throw Error('Cannot confirm sale');
        return canGrant(key);
      }
      const ctx = await proofContext(key);
      if (!ctx) return false;
      const obs = await read(ctx.checkout);
      if (obs.evidence || !(await canGrant(key))) return false;
      if (obs.status !== 'read' || !obs.complete) throw Error('Cannot confirm capture');
      const p = ctx.fact.payment;
      const matches = obs.payments.filter((r) => r.payment.paymentId === p.paymentId);
      if (matches.length !== 1) return false;
      const [{ payment, shown }] = matches;
      if (shown === 'unsure') throw Error('Capture pending');
      return shown === 'succeeded' && payment.amountMinor === p.amountMinor && payment.currency === p.currency;
    }

    async function reconcile(checkout: Checkout, onRead?: (account: ProviderAccount) => void) {
      const observation = await read(checkout);
      if (observation.status === 'read') onRead?.(checkout.account);
      return applyObservation(checkout, observation);
    }

    async function applyObservation(checkout: Checkout, observation: CheckoutObservation) {
      const recordedElsewhere: string[] = [];
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const capture = lookup(checkout.account)?.prepareCapture;
        const pending = capture && observation.status === 'read' && !observation.payments.length && (await capturePending(storage, checkout));
        const handledPayments = manual(checkout.account) ? new Set<string>() : undefined;
        if (handledPayments && observation.evidence && checkout.page.providerOrderId) {
          for (const seen of checkout.payments) {
            const events = (await storage.eventsForOrder(checkout.account, checkout.page.providerOrderId, seen.payment.paymentId)).filter(
              (e) => e.kind !== 'other'
            );
            if (events.some((e) => e.source === 'read') && events.every((e) => e.handled)) handledPayments.add(seen.payment.paymentId);
          }
        }
        const decision = decideCheckout(checkout, pending ? { ...observation, complete: false } : observation, now(), {
          policy,
          recordedElsewhere,
          handledPayments,
        });
        if (capture) {
          const recovered = await recoverCapture(storage, checkout, observation, now);
          if (recovered) decision.writes.push(recovered);
        }
        // A held checkout keeps its original observation. A later positive read can prove the money.
        if (observation.status === 'read' && (checkout.lastReadAtMs === null || observation.readAtMs >= checkout.lastReadAtMs)) {
          for (const seen of checkout.payments) {
            if (seen.decision !== 'held' || seen.shown === 'succeeded') continue;
            const rows = observation.payments.filter((row) => row.payment.paymentId === seen.payment.paymentId);
            if (rows.length !== 1 || rows[0].shown !== 'succeeded') continue;
            const fact = await readPayment(storage, paymentKey(checkout.account, seen.payment.paymentId));
            if (fact && !fact.succeeded && fact.checkoutId === checkout.id && fact.disposition.status === 'held')
              decision.writes.push({ ...fact, version: fact.version + 1, succeeded: true, payment: factsOf(rows[0].payment) });
          }
        }
        // A late hold can arrive after the subscriber stopped checking this checkout.
        if (checkout.order.kind === 'subscription_first' && decision.writes.some((r) => r.type === 'payment' && r.disposition.status === 'held')) {
          const { subscriber } = edit((await storage.get('subscriber', checkout.order.subjectId))!);
          due(subscriber, now());
          decision.writes.push(subscriber);
        }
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
      if (byAgreement(before)) {
        const found = await agreementOf(before);
        if (found) await worker().refreshAgreement(found.subscriber.id, found.sub.sequence);
        return readCheckout(before.id);
      }
      const { checkout, writes } = await reconcile(before);
      for (const record of writes) if (record.type === 'effect') await runEffect(record);
      return checkout;
    }

    async function settle(checkoutId: string): Promise<Settlement | null> {
      const before = await storage.get('checkout', checkoutId);
      if (!before) return null;
      const checkout = await settleCheckout(before);
      const id = checkout.winningPaymentId;
      let winner = id === null ? null : await readPayment(storage, paymentKey(checkout.account, id));
      if (checkout.order.kind === 'subscription_first') {
        if (subscriptions && !byAgreement(checkout)) {
          const { checkOnReturn } = worker();
          await updateSubscriber(checkout.order.subjectId, async (s) => s && checkOnReturn(s));
        }
      }
      let fulfilled = false;
      if (winner) {
        const granted = await delivered(checkout, winner);
        // The money may have gone back while the grant ran.
        winner = (await readPayment(storage, winner.id))!;
        fulfilled = granted && !fullyReversed(winner);
      }
      const capturing = await capturePending(storage, checkout);
      const agreement = byAgreement(checkout) ? ((await agreementOf(checkout))?.agreement ?? null) : null;
      return { checkout, fulfilled, state: settlementState({ checkout, winner, fulfilled, capturing, agreement }) };
    }

    async function delivered(checkout: Checkout, winner: PaymentFact) {
      if (checkout.order.kind === 'subscription_first') {
        const key = lastDeliveryId(await storage.get('subscriber', checkout.order.subjectId), winner);
        let effect = await storage.get('effect', key);
        if (effect && effect.doneAtMs === null) {
          await runEffect(effect);
          effect = await storage.get('effect', key);
        }
        return effect?.result === 'granted';
      }
      const effect = await storage.get('effect', checkout.fulfilKey ?? `fulfil:${winner.id}`);
      return !!effect && effect.result !== 'blocked' && effect.doneAtMs !== null;
    }

    async function settleReference(reference: unknown) {
      const id = parseCheckoutReference(app, reference);
      return id === null ? null : settle(id);
    }

    async function startCheckout({ order, account, validForMs, page }: StartCheckoutInput<Page>): Promise<StartCheckoutResult> {
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        let latest = await storage.latestCheckout(order.id);
        if (latest && accountId(latest.account) !== accountId(account) && (manual(account) || manual(latest.account))) {
          return { status: 'order_changed' };
        }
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
      const provider = providerFor(checkout.account);
      let answer = await provider.openPage(checkout, page);
      if (answer.ok && !provider.prepareCapture && !byAgreement(checkout) && answer.value.providerOrderId) {
        const { providerOrderId, ...plain } = answer.value;
        answer = { ok: true, value: plain };
      }
      const at = now();
      // Another lookup may have won while the answer was in flight. Never ask for this page twice.
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const found = byAgreement(checkout) ? await agreementOf(checkout) : null;
        let url: string | null;
        let writes: PaymentsRecord[];
        if (found) {
          const recorded = recordAgreementPage(found.subscriber, checkout, opened.attempt, answer, at, subscriptions!.policy);
          ({ url } = recorded);
          ({ writes } = recorded.change);
        } else ({ url, writes } = recordPage(checkout, opened.attempt, answer, at, policy));
        if (await storage.commit(writes)) {
          if (!answer.ok) {
            try {
              const alert = refusalAlert(checkout.account, answer.error, at);
              if (alert) await storage.commit([alert]); // A conflict means today's alert exists.
            } catch {
              // The provider answer and close are durable. An alert outage cannot undo them.
            }
          }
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
        if (byAgreement(checkout)) {
          const found = await agreementOf(checkout);
          if (found?.sub.status === 'awaiting_first_payment')
            await stop(found.subscriber.id, { sequence: found.sub.sequence, by: 'user', reason: 'canceled' });
          const { state } = await readCheckout(checkout.id);
          return state === 'paid' ? 'already_paid' : state !== 'closed' ? 'not_settled' : checkout.state === 'closed' ? 'already_closed' : 'canceled';
        }
        if (checkout.closedReason === 'superseded') continue;
        if (lookup(checkout.account)?.prepareCapture) {
          const a = await storage.get('attempt', 'capture:' + checkout.id);
          if (a && (a.cause === 'owner' || (a.state !== 'failed' && a.confirmedAtMs == null))) return 'not_settled';
        }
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
      const reads = new Map<string, number>();
      function onRead(account: ProviderAccount) {
        reads.set(accountId(account), now());
      }
      await sweepCheckouts(run, { storage, providerFor, read, applyObservation, onRead, now, limit, deadlineMs, leaseMs: LEASE_MS });
      if (now() >= deadlineMs) return run;
      if (subscriptions) await worker(onRead).run(deadlineMs, limit, run.errors);
      if (hasManual && now() < deadlineMs) {
        try {
          await desk.checkMarks();
        } catch (error) {
          run.errors.push({ id: 'read mark reminders', message: messageOf(error) });
        }
      }
      if (now() < deadlineMs) {
        try {
          await remindOperators(storage, now(), limit);
        } catch (error) {
          run.errors.push({ id: 'reversal reminders', message: messageOf(error) });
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
      for (const activity of activities) {
        if (now() >= deadlineMs) break;
        try {
          await activity.check(deadlineMs, reads.get(activity.id) ?? null);
        } catch (error) {
          run.errors.push({ id: activity.id, message: messageOf(error) });
        }
      }
      return run;
    }

    /**
     * Record a person's decision once. Only reversal proof can mark a hold refunded.
     * Recheck eligibility on every attempt, including after an operator saw the hold.
     */
    async function resolveHold({ paymentKey: id, action, by, note, period, override }: ResolveHoldInput): Promise<HoldResult> {
      const unavailable = { ok: false, reason: 'unavailable' } as const;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const fact = await readPayment(storage, id);
        if (fact?.disposition.status !== 'held' || fact.disposition.hold.resolution !== null) return unavailable;
        if (action !== 'fulfilled' && action !== 'dismissed') return unavailable;
        const held = await agreementSale(id);
        if (held) {
          const { subjectId } = held.fact.subscription!;
          // Money may have moved since the hold. Only a look taken now may release it.
          if (action === 'fulfilled' && !(await worker().refreshAgreement(subjectId, held.sub.sequence))) return unavailable;
          const latest = (await readPayment(storage, id))!;
          const subscriber = (await storage.get('subscriber', subjectId))!;
          const sub = subscriber.subscriptions[held.sub.sequence - 1];
          const events = await storage.eventsForOrder(fact.account, sub.agreement!.id!, fact.payment.paymentId);
          const page = await readCheckout(sub.firstCheckoutId);
          const change = resolveSale(subscriber, latest, page, action, { by, note }, events, now(), subscriptions!.policy);
          if (!change) return unavailable;
          if (await storage.commit(change.writes)) return { ok: true };
          continue;
        }
        if (!available(fact)) return unavailable;
        if (action === 'fulfilled' && manual(fact.account)) {
          if (!fact.checkoutId) return unavailable;
          const c = await readCheckout(fact.checkoutId);
          const obs = await read(c);
          await applyObservation(c, obs);
          if (
            obs.status !== 'read' ||
            !obs.complete ||
            obs.evidence ||
            !c.page.providerOrderId ||
            (await hasReturnEvidence(storage, fact.account, c.page.providerOrderId, fact.payment.paymentId)) ||
            !obs.payments.some(
              (p) =>
                p.payment.paymentId === fact.payment.paymentId &&
                p.shown === 'succeeded' &&
                p.payment.amountMinor === fact.payment.amountMinor &&
                p.payment.currency === fact.payment.currency
            )
          )
            return unavailable;
          if (!fact.succeeded) {
            if (!(await readPayment(storage, id))?.succeeded) return unavailable;
            continue;
          }
        }
        const atMs = now();
        const hold = { ...fact.disposition.hold, resolution: { action, by, note, atMs } };
        const writes: PaymentsRecord[] = [{ ...fact, version: fact.version + 1, disposition: { status: 'held', hold } }];
        if (action === 'fulfilled') {
          const { checkoutId, payment, account } = fact;
          if (checkoutId === null) {
            if (!subscriptions || !fact.subscription || period === undefined || !override) return unavailable;
            const subscriber = await storage.get('subscriber', fact.subscription.subjectId);
            if (!subscriber) return unavailable;
            const admission = admitHeld(subscriber, fact, period, override, hold.resolution, subscriptions.policy);
            if (!admission.ok) return admission;
            if (await storage.commit(admission.writes)) return { ok: true };
            continue;
          }
          const checkout = await storage.get('checkout', checkoutId);
          if (!checkout) return unavailable;
          const reason = await checkoutRefusal(storage, checkout, fact, hold);
          if (reason) return { ok: false, reason };
          const fulfilKey = hold.reason === 'blocked' ? `fulfil-retry:${fact.version}:${id}` : `fulfil:${id}`;
          const attempt = hold.reason === 'blocked' ? (hold.attempt ?? 1) + 1 : 1;
          // Compete on the checkout too: two different holds cannot both win the order.
          writes.push(
            { ...checkout, fulfilKey, version: checkout.version + 1, state: 'paid', closedReason: null, winningPaymentId: payment.paymentId, updatedAtMs: atMs },
            newEffect(fulfilKey, { kind: 'fulfil', attempt, checkoutId, order: checkout.order, account, payment }, atMs)
          );
        } else {
          await closeUndelivered(storage, fact, writes, atMs);
        }
        if (manual(fact.account) && fact.checkoutId) {
          if (action === 'fulfilled') {
            const updated = writes.find((w) => w.type === 'checkout');
            if (updated) delete updated.readMarkClosed;
          } else {
            const { providerOrderId } = (await readCheckout(fact.checkoutId)).page;
            if (providerOrderId) {
              for (const e of await storage.eventsForOrder(fact.account, providerOrderId, fact.payment.paymentId)) {
                if (e.source === 'read' && !e.handled) writes.push({ ...e, version: e.version + 1, handled: { by, note, atMs } });
              }
            }
          }
        }
        if (await storage.commit(writes)) return { ok: true };
      }
      throw new Error(`Could not resolve hold ${id}`);
    }

    async function subscribe(input: { account?: ProviderAccount; subjectId: string; orderId: string; plan: Plan; validForMs: number; page: Page }): Promise<SubscribeResult> {
      if (!subscriptions) throw new Error('Subscriptions disabled');
      const source = input.account ? sourceOf(input.account) : sources[0];
      if (!source) return { status: 'unavailable' };
      const { account } = source;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        let subscriber = await storage.get('subscriber', input.subjectId);
        const previous = subscriber?.subscriptions.at(-1);
        const awaiting = previous?.status === 'awaiting_first_payment';
        const settled = awaiting ? await settle(previous.firstCheckoutId) : null;
        if (awaiting) subscriber = await storage.get('subscriber', input.subjectId);
        const last = subscriber?.subscriptions.at(-1);
        if (!source.salesEnabled || subscriber?.erasedAtMs != null) return { status: 'unavailable' };
        if (subscriber?.subscriptions.some((sub) => sub.status === 'live')) return { status: 'already_subscribed' };
        if (awaiting) {
          if (!settled || last?.firstCheckoutId !== previous.firstCheckoutId || last.stop || last.status !== 'awaiting_first_payment')
            return { status: 'checking' };
          if (canonical(last.plan) !== canonical(input.plan)) return { status: 'order_changed' };
          const latest = settled.checkout;
          if (accountId(latest.account) !== accountId(account)) return { status: 'order_changed' };
          // Approved already, or not seen just now: a second visit to the page could buy twice.
          if (last.agreement && (last.agreement.status !== 'approval_pending' || last.agreement.unreadableSinceMs !== null)) return { status: 'checking' };
          const page = openCheckout({ app, account, latest, order: latest.order, validForMs: input.validForMs, policy, nowMs: now() });
          return page.status === 'reuse' ? { status: 'redirect', url: page.url } : { status: 'checking' };
        }
        const nowMs = now();
        const agreement = isAgreement(source) ? newAgreement(nowMs + input.validForMs, nowMs) : undefined;
        const decision = openSubscription({ ...input, subscriber, app, policy, nowMs, account, salesEnabled: true, agreement });
        if (!decision) return { status: 'checking' };
        const scan = startScan(account, nowMs);
        if (!agreement && !(await storage.get('scan', scan.id))) decision.writes.push(scan);
        if (await storage.commit(decision.writes)) return openPage(decision, { ...input.page, saveCard: true });
        if (await storage.get('checkout', decision.checkout.id)) {
          const current = await storage.get('subscriber', input.subjectId);
          if (current?.version === subscriber?.version) return { status: 'order_changed' };
        }
      }
      throw new Error(`Could not subscribe ${input.subjectId}`);
    }

    async function updateSubscriber(subjectId: string, decide: (s: Subscriber | null) => Promise<Change | null>) {
      if (!subscriptions) throw new Error('Subscriptions disabled');
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const change = await decide(await storage.get('subscriber', subjectId));
        if (!change) return false;
        if (await storage.commit(change.writes)) return true;
      }
      throw new Error(`Could not update subscriber ${subjectId}`);
    }

    async function stop(subjectId: string, cancel?: { sequence: number; by: 'user' | 'admin'; reason: string }) {
      if (!subscriptions) throw new Error('Subscriptions disabled');
      return updateSubscriber(subjectId, async (subscriber) => {
        const change = cancel
          ? subscriber && requestCancel(subscriber, cancel.sequence, cancel.by, cancel.reason, now(), subscriptions.policy)
          : requestErasure({ subjectId, app, account: sources[0].account, subscriber, nowMs: now() }, subscriptions.policy);
        if (!change) return null;
        const first = change.subscriber.subscriptions.at(-1);
        if (first?.status === 'awaiting_first_payment' && first.stop) {
          const checkout = await readCheckout(first.firstCheckoutId);
          if (first.agreement) stopFirstPage(change, first, checkout, first.stop.atMs, subscriptions.policy);
          else cancelFirst(change, cancel ? await settleCheckout(checkout) : checkout, first.stop.atMs);
        }
        return change;
      });
    }

    const api = {
      refunds,
      approveReference,
      observeReference,
      observeAgreement,
      notCaptured,
      canGrant,
      confirmCapture,
      returnReported,
      ...desk.api,
      ...attention(storage, subscriptionStorage, manual),
      startCheckout,
      settle,
      settleReference,
      cancel,
      runDue,
      resolveHold,
      subscribe,
      resolveOwed: async (
        subjectId: string,
        paymentKey: string,
        kind: Exclude<Owed['kind'], 'refund'>,
        resolution: { by: string; note: string }
      ): Promise<OwedResult> => {
        if (!(await storage.get('payment', paymentKey))) return { ok: false, reason: 'unavailable' };
        const ok = await updateSubscriber(subjectId, async (s) => s && resolveOwed(s, paymentKey, kind, { ...resolution, atMs: now() }));
        return ok ? { ok: true } : { ok: false, reason: 'unavailable' };
      },
      resolveOrder: (subjectId: string, sequence: number, ids: string[], decision: { by: string; note: string }) =>
        updateSubscriber(subjectId, async (s) => {
          if (!s || !subscriptions) return null;
          return resolveOrder(s, sequence, ids, decision.by, decision.note, now(), subscriptions.policy);
        }),
      retryOrder: (subjectId: string, attemptId: string) =>
        updateSubscriber(subjectId, async (s) => {
          const failed = await storage.get('attempt', attemptId);
          return s && failed && retryOrder(s, failed, now());
        }),
      requestResume: (subjectId: string, sequence: number) => {
        // A commit retry may take back only the stop this request first saw, never a later cancel.
        let requested: number | undefined;
        return updateSubscriber(subjectId, async (s) => {
          const stop = s?.subscriptions[sequence - 1]?.stop;
          const at = stop ? stoppedAtMs(stop) : undefined;
          requested ??= at;
          return s && at === requested ? requestResume(s, sequence, now(), subscriptions!.policy) : null;
        });
      },
      requestCancel: (subjectId: string, sequence: number, by: 'user' | 'admin', reason: string) => stop(subjectId, { sequence, by, reason }),
      requestErasure: (subjectId: string) => stop(subjectId),
    };
    return { api, runEffect };
  }

  const direct = bind(options.storage);
  type Api = typeof direct.api;

  /**
   * Transactional outbox dispatch: the call commits its decision together with its effects, then
   * runs exactly the effects it created, before it returns. Best effort: a failing effect stays
   * due and `runDue` retries it, and the call still answers with what it committed.
   */
  function dispatched<A extends unknown[], R>(pick: (api: Api) => (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
      const box = outbox(options.storage);
      const { api, runEffect } = bind(box.db, box);
      try {
        return await pick(api)(...args);
      } finally {
        await box.drain(runEffect);
      }
    };
  }

  type Method = (...args: unknown[]) => Promise<unknown>;
  function dispatchEach<T extends object>(methods: T, pick: (api: Api) => T): T {
    const names = Object.keys(methods) as Array<keyof T>;
    return Object.fromEntries(names.map((name) => [name, dispatched((api) => pick(api)[name] as Method)])) as T;
  }

  // runDue runs what is due itself, effects included.
  const { refunds, runDue, ...calls } = direct.api;
  return {
    ...dispatchEach(calls, (api) => api),
    refunds: dispatchEach(refunds, (api) => api.refunds),
    runDue,
  };
}
