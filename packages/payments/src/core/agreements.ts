/**
 * Subscriptions the provider bills by itself under an agreement the buyer approved (PayPal).
 *
 * One read of an agreement returns its status and its whole sale history. One pure decision then
 * updates the subscriber, the first page and the payments together. So there is one state machine:
 * the checkout sweep never decides an agreement's money, and neither does the renewal queue.
 *
 * - Sales are decided in the order they were charged. The next one is admitted only once the one
 *   before it was delivered, refunded or dismissed. Nothing can be delivered out of order.
 * - Paid time advances when a sale was delivered, never when it was only seen.
 * - Ending or cancelling a subscription never decides money. An agreement is followed until the
 *   provider shows it can bill no more and every sale under it has a final decision.
 */
import { closeEffect } from './decide.js';
import { cancelCheckout, recordPage, type OpenedPage } from './checkout.js';
import type { MutationResult } from '../types/provider-result.js';
import { agreementEnded, agreementMayBill, deliveryPending, requestOverMs } from './order-review.js';
import { alertEffect, newEffect, periodPaidId } from './effects.js';
import { alert, due, edit, owe, periodReversed, publish, stop, stoppedUnpaid, stopUnpaid, withdrawUnpaid, type Change } from './lifecycle.js';
import { DAY, HOUR } from './periods.js';
import { priceMismatch } from './holds.js';
import { initialBalance, reversedMinor } from './reversals.js';
import { accountOf, type GrantReader } from './storage.js';
import { paymentKey, type Checkout, type HoldReason, type PaymentFact, type ProviderAttempt, type ProviderEvent } from './records.js';
import type { Agreement, AgreementRead, AgreementSale, GrantResult, Subscriber, Subscription, SubscriptionPolicy } from './subscriptions.js';

const MINUTE = 60_000;
/** The sale list may lag behind the charge. An absent sale proves nothing before this. */
const SALES_LAG_MS = 6 * HOUR;
const FIRST_CHARGE_MS = DAY;
/** How long the cycle counter may disagree with the sale list before the sale is judged without it. */
const COUNTER_LAG_MS = DAY;
const UNREADABLE_ALERT_MS = 6 * HOUR;
/** The cancellation that tells the owner the ones before it did not help. */
const CANCEL_ALERT_TRY = 3;
const FIRST_READS = [10 * MINUTE, HOUR, 6 * HOUR];
/** From the end of the paid time: the renewal, then the provider's own retries. */
const RENEWAL_READS = [-HOUR, 6 * HOUR, DAY, 3 * DAY, 6 * DAY, 11 * DAY];

const settled = (sale: AgreementSale) => sale.decision === 'refunded' || sale.decision === 'dismissed' || (sale.decision === 'granted' && sale.delivered);
const charged = (status: AgreementSale['status']) => status === 'completed' || status === 'refunded' || status === 'partially_refunded';

/**
 * What the owner should look at with the provider: the alerts of an agreement that still hold.
 * The core keeps trying both.
 */
export function agreementProblem(agreement: Agreement): 'still_billable' | 'unreadable' | null {
  if (agreement.cancelAtMs !== null && agreement.cancelTries >= CANCEL_ALERT_TRY && agreementMayBill(agreement)) return 'still_billable';
  return agreement.unreadableSinceMs !== null && agreement.unreadableAlerted ? 'unreadable' : null;
}

/** Whether money may be on its way: not read since `sinceMs`, or a sale without a final decision. */
export function agreementUndecided(agreement: Agreement, sinceMs: number): boolean {
  return agreement.unreadableSinceMs !== null || agreement.readAtMs === null || agreement.readAtMs < sinceMs || !agreement.sales.every(settled);
}

/** Whether the next period is still expected to be charged, by our order or by the provider itself. */
export function stillRenews(sub: Subscription): boolean {
  if (sub.status !== 'live' || sub.stop) return false;
  return sub.agreement ? agreementMayBill(sub.agreement) : sub.order?.state === 'exists';
}

export function newAgreement(deadlineMs: number, now: number): Agreement {
  return {
    id: null, status: 'approval_pending', statusAtMs: null, deadlineMs, openedAtMs: now, sales: [], readAtMs: null,
    nextReadAtMs: now + FIRST_READS[0], unreadableSinceMs: null, cancelTries: 0, cancelSentAtMs: null, cancelAtMs: null, closedAtMs: null,
  };
}

function addInterval(atMs: number, { unit, count }: AgreementRead['interval']): number | null {
  if (unit === 'day') return atMs + count * DAY;
  const date = new Date(atMs);
  // What the provider does with a day the next month lacks is not known. A person decides.
  if (date.getUTCDate() > 28) return null;
  date.setUTCMonth(date.getUTCMonth() + count);
  return date.getTime();
}

/**
 * When the cycle a sale pays for began. A charge that succeeded on a retry is later than that, so a
 * renewal counts from the end of the period before it. Null when the calendar cannot be known.
 */
function cycleStart(sales: AgreementSale[], index: number, interval: AgreementRead['interval']): number | null {
  const { atMs } = sales[index];
  let start = sales[index - 1]?.endMs ?? atMs;
  if (start >= atMs) return atMs;
  for (;;) {
    const next = addInterval(start, interval);
    if (next === null) return null;
    if (next > atMs) return start;
    start = next;
  }
}

/**
 * Until when a sale pays. `wait` while the provider's own answers do not agree yet, null when only
 * a person can tell. The next billing time belongs to the newest sale only when it can be the end
 * of that sale's cycle: a counter that agrees, and not further away than one interval.
 */
function saleEnd(sales: AgreementSale[], index: number, read: AgreementRead, readAtMs: number): number | 'wait' | null {
  const sale = sales[index];
  const start = cycleStart(sales, index, read.interval);
  const calendar = start === null ? null : addInterval(start, read.interval);
  // A newer sale only proves that this cycle is over. When it was charged says nothing: it may be a retry.
  const newer = sales[index + 1];
  if (newer) return calendar ?? Math.min(newer.atMs, sale.atMs + read.interval.count * 31 * DAY);
  const next = read.nextBillingAtMs;
  const longest = sale.atMs + read.interval.count * (read.interval.unit === 'day' ? 1 : 31) * DAY + DAY;
  const fits = next !== null && next > sale.atMs && next <= longest;
  const agrees = read.cyclesCompleted === null || read.cyclesCompleted === sales.length;
  if (fits && agrees) return next;
  const ended = read.status === 'cancelled' || read.status === 'expired';
  if (!ended && readAtMs - sale.atMs < COUNTER_LAG_MS) return 'wait';
  return fits ? next : calendar;
}

/** Subscriptions this one would run beside, or was replaced by. An older one counts too: pages may be found paid in any order. */
const otherPurchases = (s: Subscriber, sub: Subscription) =>
  s.subscriptions.filter(
    (other) =>
      other.sequence !== sub.sequence &&
      (other.status === 'live' || deliveryPending(other) || (other.sequence > sub.sequence && other.endedReason !== 'not_paid'))
  );

/** Charged after the subscription was stopped, after its page expired unpaid, or replaced since. */
function tooLate(s: Subscriber, sub: Subscription, atMs: number) {
  if (s.erasedAtMs !== null || (sub.stop && atMs >= sub.stop.atMs)) return true;
  // The provider's time decides, not whether the page was closed by the time we looked.
  const unpaid = sub.status === 'awaiting_first_payment' || sub.endedReason === 'not_paid';
  if (unpaid && atMs >= sub.agreement!.deadlineMs) return true;
  return sub.status === 'ended' && (otherPurchases(s, sub).length > 0 || (!unpaid && !sub.stop));
}

export interface AgreementContext {
  sequence: number;
  checkout: Checkout;
  read: AgreementRead;
  readAtMs: number;
  now: number;
  policy: SubscriptionPolicy;
  /** Stored provider events of each sale, by sale id. */
  events: ReadonlyMap<string, ProviderEvent[]>;
  /** Facts already stored for the sales, by payment key. */
  facts: ReadonlyMap<string, PaymentFact>;
}

/** A returned payment, unless the owner looked at the evidence and granted the sale after it. */
export function returnedMoney(sale: AgreementSale, events: ProviderEvent[]) {
  if (sale.refundSeenAtMs !== null) return true;
  return events.some((e) => e.kind !== 'other' && !(e.handled && sale.ownerGrantAtMs !== null && e.handled.atMs <= sale.ownerGrantAtMs));
}

/** Null when a newer read was already applied: each read holds the whole history, so it adds nothing. */
export function applyAgreementRead(before: Subscriber, ctx: AgreementContext): Change | null {
  const { read, readAtMs, now, policy, checkout } = ctx;
  const change = edit(before);
  const { subscriber: s, writes } = change;
  const sub = s.subscriptions[ctx.sequence - 1];
  const agreement = sub.agreement!;
  if (agreement.readAtMs !== null && readAtMs < agreement.readAtMs) return null;
  if (read.id !== agreement.id || (read.status !== 'missing' && read.reference !== checkout.reference)) throw new Error(`Agreement ${read.id} is not of checkout ${checkout.id}`);
  agreement.readAtMs = readAtMs;
  agreement.unreadableSinceMs = null;
  agreement.unreadableAlerted = false;
  if (read.status !== 'unknown') {
    if (agreement.status !== read.status) agreement.statusAtMs = read.statusAtMs ?? readAtMs;
    agreement.status = read.status;
  }
  seeSales(change, sub, ctx);

  if (agreementEnded(agreement) && !sub.stop && sub.status !== 'ended') {
    const buyer = agreement.status === 'cancelled';
    stop(sub, { by: buyer ? 'customer_at_provider' : 'system', reason: `agreement ${agreement.status}`, atMs: Math.max(agreement.statusAtMs!, (agreement.sales.at(-1)?.atMs ?? 0) + 1) });
  }
  const page = decideSales(change, sub, ctx);
  if (sub.status === 'awaiting_first_payment') endUnpaidPage(change, sub, page, ctx);
  if (sub.status === 'live' && !sub.stop && sub.paidEndMs !== null && readAtMs > sub.paidEndMs + policy.endUnpaidAfterDays * DAY && agreement.sales.every(settled)) {
    stopUnpaid(change, sub, `agreement ${agreement.id}`, now);
  }
  finishAgreement(change, sub, now, policy);
  return { subscriber: s, writes };
}

function seeSales(change: Change, sub: Subscription, { read, readAtMs, now, events, facts }: AgreementContext) {
  const agreement = sub.agreement!;
  const account = accountOf(change.subscriber, sub);
  for (const { id, atMs, amountMinor, currency, status } of read.sales) {
    if (!charged(status)) continue;
    let sale = agreement.sales.find((known) => known.id === id);
    if (!sale) {
      sale = { id, atMs, amountMinor, currency, status, refundSeenAtMs: null, endMs: null, decision: null, decidedAtMs: null, delivered: false, deliveries: 0, ownerGrantAtMs: null };
      agreement.sales.push(sale);
      agreement.closedAtMs = null;
    }
    const news = status !== 'completed' && (sale.refundSeenAtMs === null || sale.status !== status);
    sale.status = status;
    if (!news) continue;
    sale.refundSeenAtMs ??= readAtMs;
    // The webhook or the owner may have told us first: one returned payment is one task.
    const fact = facts.get(paymentKey(account, id));
    if (events.get(id)?.some((e) => e.kind !== 'other') || (fact && reversedMinor(fact) > 0)) continue;
    const eventId = `read:${account.provider}:${account.merchantAccount}:${id}:${status}`;
    change.writes.push(
      { type: 'providerEvent', version: 1, id: eventId, account, source: 'read', kind: 'refund', eventType: `sale.${status}`, captureId: id, receivedAtMs: now },
      alertEffect(`event:${eventId}`, { account, subjectId: change.subscriber.id, reason: 'provider_event', checkoutId: null, paymentId: id, detail: eventId }, now)
    );
  }
  agreement.sales.sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : 1));
}

function decideSales(change: Change, sub: Subscription, ctx: AgreementContext): Checkout {
  const { subscriber: s } = change;
  const { read, readAtMs, now } = ctx;
  const { sales } = sub.agreement!;
  // A held sale needs its end too: the owner may release it, and the next cycle counts from it.
  for (const [index, sale] of sales.entries()) {
    if (sale.decision === null || sale.endMs !== null) continue;
    const end = saleEnd(sales, index, read, readAtMs);
    if (end !== 'wait') sale.endMs = end;
  }
  for (const [index, sale] of sales.entries()) {
    if (settled(sale)) continue;
    if (sale.decision !== null) break;
    const others = otherPurchases(s, sub);
    // Whether a newer purchase replaces this one is known once its page is paid or closed.
    if (sub.status === 'ended' && others.some((other) => other.status === 'awaiting_first_payment')) break;
    if (tooLate(s, sub, sale.atMs)) {
      holdSale(change, sub, sale, index, 'late', 'charged after the subscription ended', now);
      owe(change, sub, paymentKey(accountOf(s, sub), sale.id), 'refund', 'late agreement sale', now, sale.id);
      if (sub.status === 'awaiting_first_payment') stop(sub, { by: 'system', reason: 'approved after the page expired', atMs: now });
      continue;
    }
    if (priceMismatch(sale, sub.plan)) {
      holdSale(change, sub, sale, index, 'wrong_amount', 'the sale is not the plan price', now);
      break;
    }
    if (sales.slice(index + 1).some((other) => other.decision !== null)) {
      holdSale(change, sub, sale, index, 'unclear', 'found after a later sale was decided', now);
      break;
    }
    if (returnedMoney(sale, ctx.events.get(sale.id) ?? [])) {
      holdSale(change, sub, sale, index, 'unclear', 'money was returned before delivery', now);
      break;
    }
    if (read.cyclesCompleted !== null && index >= read.cyclesCompleted) {
      if (readAtMs - sale.atMs < COUNTER_LAG_MS) break;
      holdSale(change, sub, sale, index, 'duplicate', 'more sales than billed cycles', now);
      break;
    }
    const end = saleEnd(sales, index, read, readAtMs);
    if (end === 'wait') break;
    if (end === null) {
      holdSale(change, sub, sale, index, 'unclear', 'the end of the paid period is not known', now);
      break;
    }
    sale.endMs = end;
    admit(change, sub, sale, index, ctx.checkout, now);
    if (index === 0) return change.writes.find((w): w is Checkout => w.type === 'checkout')!;
    break;
  }
  return ctx.checkout;
}

function factOf(change: Change, sub: Subscription, sale: AgreementSale, period: number, now: number): PaymentFact {
  const account = accountOf(change.subscriber, sub);
  return {
    type: 'payment',
    ...initialBalance(true),
    id: paymentKey(account, sale.id),
    version: 1,
    account,
    payment: { paymentId: sale.id, amountMinor: sale.amountMinor, currency: sale.currency, date: new Date(sale.atMs).toISOString(), customerId: null, paymentMethodId: null, documentId: null },
    // The first page is the subscription's. Its sales are decided here, never as a checkout's.
    checkoutId: null,
    subscription: { subjectId: change.subscriber.id, sequence: sub.sequence, period },
    disposition: { status: 'fulfilled' },
    recordedAtMs: now,
  };
}

function holdSale(change: Change, sub: Subscription, sale: AgreementSale, period: number, reason: HoldReason, detail: string, now: number) {
  sale.decision = 'held';
  sale.decidedAtMs = now;
  const fact = factOf(change, sub, sale, period, now);
  fact.disposition = { status: 'held', hold: { reason, detail, heldAtMs: now, resolution: null } };
  change.writes.push(fact);
  // A late sale is owed back, and that alert carries it.
  if (reason !== 'late') alert(change, 'payment_held', `${reason} agreement sale: ${detail}`, now, sub, sale.id);
}

function admit(change: Change, sub: Subscription, sale: AgreementSale, period: number, page: Checkout, now: number) {
  const fact = factOf(change, sub, sale, period, now);
  change.writes.push(fact);
  if (period === 0) {
    const seen = { payment: fact.payment, shown: 'succeeded' as const, shownAtMs: now, everSucceeded: true, decision: 'fulfilled' as const };
    change.writes.push({ ...page, version: page.version + 1, state: 'paid', closedReason: null, winningPaymentId: sale.id, payments: [seen], nextCheckAtMs: null, updatedAtMs: now });
  }
  if (sub.entitledUntilMs !== null && now >= sub.entitledUntilMs) owe(change, sub, fact.id, 'late_grant', 'entitlement lapsed', now);
  deliver(change, sub, sale, period, fact.id, now);
}

/** The app grants at most once per payment, so a second delivery the owner asked for is safe. */
function deliver(change: Change, sub: Subscription, sale: AgreementSale, period: number, key: string, now: number) {
  sale.decision = 'granted';
  sale.decidedAtMs = now;
  sale.deliveries++;
  change.writes.push(newEffect(periodPaidId(key, sale.deliveries), { kind: 'period_paid', subjectId: change.subscriber.id, sequence: sub.sequence, period, paymentKey: key, plan: sub.plan }, now));
}

function endPage(change: Change, sub: Subscription, page: Checkout, now: number) {
  sub.status = 'ended';
  sub.endedReason = 'not_paid';
  if (page.state !== 'open' && page.state !== 'opening') return;
  if (sub.stop && !sub.agreement!.sales.length) {
    const canceled = cancelCheckout(page, now);
    if (canceled.status === 'canceled') change.writes.push(...canceled.writes);
    return;
  }
  const closed: Checkout = { ...page, version: page.version + 1, state: 'closed', closedReason: sub.agreement!.sales.length ? 'held' : 'unpaid', nextCheckAtMs: null, updatedAtMs: now };
  change.writes.push(closed, closeEffect(closed, now));
}

/** Stopped before anything was approved: no charge can be hiding, so the page ends with the stop. */
export function stopFirstPage(change: Change, sub: Subscription, page: Checkout, now: number, policy: SubscriptionPolicy) {
  const agreement = sub.agreement!;
  if (agreement.status === 'approval_pending' && !agreement.sales.length) endPage(change, sub, page, now);
  finishAgreement(change, sub, now, policy);
  if (sub.status === 'awaiting_first_payment') wakeAgreement(change, sub, now);
}

/** The create answer never came. Nobody has the link, so nothing can be charged under it. */
export function closeUnopened(before: Subscriber, sequence: number, page: Checkout, now: number, policy: SubscriptionPolicy): Change {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  if (sub.status === 'awaiting_first_payment') endPage(change, sub, page, now);
  finishAgreement(change, sub, now, policy);
  return change;
}

/**
 * Record the answer to opening the page. The agreement's id is kept even when the page was closed
 * meanwhile: the provider may still charge under it, so it is followed until it cannot.
 */
export function recordAgreementPage(
  before: Subscriber, page: Checkout, attempt: ProviderAttempt, answer: MutationResult<OpenedPage>, now: number, policy: SubscriptionPolicy
): { url: string | null; change: Change } {
  const change = edit(before);
  const sub = change.subscriber.subscriptions.find((s) => s.firstCheckoutId === page.id)!;
  const agreement = sub.agreement!;
  const id = answer.ok ? answer.value.providerOrderId : answer.error.evidence?.agreementId;
  if (answer.ok && !id) throw new TypeError(`The page of ${page.id} names no agreement`);
  const { url, writes } = recordPage(page, attempt, answer, now);
  for (const record of writes) {
    if (record.type === 'attempt' && id) record.providerIds = { ...record.providerIds, agreementId: id };
    if (record.type !== 'checkout') continue;
    record.nextCheckAtMs = null;
    if (record.state === 'closed') {
      sub.status = 'ended';
      sub.endedReason = 'not_paid';
    }
  }
  if (id) {
    agreement.id = id;
    agreement.closedAtMs = null;
    if (answer.ok) agreement.deadlineMs = answer.value.expiresAtMs;
  }
  change.writes.push(...writes);
  finishAgreement(change, sub, now, policy);
  return { url, change };
}

/** The provider named the agreement before our own create answer was stored, or that answer was lost. */
export function nameAgreement(before: Subscriber, sequence: number, id: string, now: number, policy: SubscriptionPolicy): Change {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  sub.agreement!.id = id;
  sub.agreement!.closedAtMs = null;
  finishAgreement(change, sub, now, policy);
  return change;
}

function endUnpaidPage(change: Change, sub: Subscription, page: Checkout, { readAtMs, now }: AgreementContext) {
  const agreement = sub.agreement!;
  if (agreement.sales.length) {
    // Every sale went back or was held as late: nothing is left that could start the subscription.
    if (!agreement.sales.every((sale) => sale.decision === 'refunded' || sale.decision === 'dismissed' || (sale.decision === 'held' && sub.stop))) return;
    stop(sub, { by: 'system', reason: 'first payment not granted', atMs: now });
    endPage(change, sub, page, now);
  } else if (agreement.status === 'approval_pending') {
    // The provider charges only after approval, so no charge can be hiding here.
    if (sub.stop || readAtMs >= agreement.deadlineMs) endPage(change, sub, page, now);
  } else if (agreementEnded(agreement)) {
    if (readAtMs >= agreement.statusAtMs! + SALES_LAG_MS) endPage(change, sub, page, now);
  } else if (readAtMs >= agreement.statusAtMs! + FIRST_CHARGE_MS) {
    stop(sub, { by: 'system', reason: 'first charge missing', atMs: now });
    alert(change, 'order_failed', `No first charge under agreement ${agreement.id}`, now, sub);
    endPage(change, sub, page, now);
  }
}

/** What follows from the state itself, whoever changed it: cancelling, closing, access and the next look. */
export function finishAgreement(change: Change, sub: Subscription, now: number, policy: SubscriptionPolicy) {
  const agreement = sub.agreement!;
  if (agreementMayBill(agreement)) {
    agreement.closedAtMs = null;
    // Our cancellation may still arrive, unless the agreement was read billable once the request was surely over.
    const { cancelSentAtMs, readAtMs } = agreement;
    const canceling = cancelSentAtMs !== null && (readAtMs === null || readAtMs <= cancelSentAtMs + requestOverMs(policy));
    if (!canceling) withdrawUnpaid(change.subscriber, sub);
    if (sub.stop || sub.status === 'ended') agreement.cancelAtMs ??= now;
    // A charge made before the unpaid stop turned up. Its delivery decides whether the stop still holds.
    // A held sale waits for a person, and billing must not go on meanwhile.
    const deciding = !agreement.sales.every(settled) && !agreement.sales.some((sale) => sale.decision === 'held');
    if (!canceling && stoppedUnpaid(change.subscriber, sub) && deciding) agreement.cancelAtMs = now + HOUR;
  } else agreement.cancelAtMs = null;
  const ended = sub.status === 'ended';
  const quiet = agreement.id === null ? ended : agreementEnded(agreement) && agreement.readAtMs !== null && agreement.readAtMs >= agreement.statusAtMs! + SALES_LAG_MS;
  if (quiet && agreement.sales.every(settled)) agreement.closedAtMs ??= now;
  publish(change, sub, now, policy);
  agreement.nextReadAtMs = nextRead(sub, now);
  due(change.subscriber, agreement.nextReadAtMs);
  due(change.subscriber, agreement.cancelAtMs);
}

function nextRead(sub: Subscription, now: number): number | null {
  const agreement = sub.agreement!;
  if (agreement.id === null) return sub.status === 'ended' ? null : Math.max(agreement.deadlineMs, now + MINUTE);
  if (agreement.closedAtMs !== null) return null;
  const after = (from: number, offsets: number[]) => offsets.map((offset) => from + offset).find((at) => at > now);
  if (agreementEnded(agreement)) return after(agreement.statusAtMs!, [SALES_LAG_MS, SALES_LAG_MS + HOUR]) ?? now + DAY;
  if (agreement.cancelAtMs !== null) return now + HOUR;
  if (sub.status === 'awaiting_first_payment') {
    // Approved: the charge is seconds away and the list lags by minutes.
    if (agreement.status !== 'approval_pending') return now + (now < agreement.statusAtMs! + HOUR ? 10 * MINUTE : HOUR);
    return Math.min(after(agreement.openedAtMs, FIRST_READS) ?? Infinity, Math.max(agreement.deadlineMs, now + 5 * MINUTE));
  }
  // An old approval link may still be used. The looks thin out, but one always comes before a second charge.
  if (sub.status === 'ended') return now + Math.min(7 * DAY, Math.max(DAY, (now - agreement.deadlineMs) / 2));
  if (agreement.sales.some((sale) => sale.decision === null)) return now + HOUR;
  return (sub.paidEndMs === null ? undefined : after(sub.paidEndMs, RENEWAL_READS)) ?? now + DAY;
}

/** The provider did not answer. Nothing is concluded, and a person is told once it lasts. */
export function agreementUnreadable(before: Subscriber, sequence: number, message: string, now: number): Change {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  const agreement = sub.agreement!;
  const since = (agreement.unreadableSinceMs ??= now);
  if (now - since >= UNREADABLE_ALERT_MS) {
    const ids = { subjectId: before.id, reason: 'listing_incomplete' as const, checkoutId: sub.firstCheckoutId, paymentId: null };
    if (!agreement.unreadableAlerted) change.writes.push(alertEffect(`agreement:${agreement.id}:${since}`, { ...ids, detail: message.slice(0, 200) }, now));
    agreement.unreadableAlerted = true;
  }
  agreement.nextReadAtMs = now + 30 * MINUTE;
  due(change.subscriber, agreement.nextReadAtMs);
  return change;
}

/** Record the cancellation before it is sent. Only a later read proves it happened. */
export function beginAgreementCancel(before: Subscriber, sequence: number, now: number): { change: Change; attempt: ProviderAttempt } | null {
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  const agreement = sub.agreement!;
  if (!agreementMayBill(agreement) || agreement.cancelAtMs === null || agreement.cancelAtMs > now) return null;
  const tries = ++agreement.cancelTries;
  agreement.cancelSentAtMs = now;
  agreement.cancelAtMs = now + (tries === 1 ? HOUR : tries === 2 ? 6 * HOUR : DAY);
  const attempt: ProviderAttempt = {
    type: 'attempt', id: `${agreement.id}#cancel${tries}`, version: 1, account: accountOf(before, sub), operation: 'cancel_agreement',
    terms: { agreementId: agreement.id!, reason: sub.stop?.reason ?? 'ended' }, state: 'sent', providerIds: {}, error: null, sentAtMs: now, answeredAtMs: null,
  };
  if (tries === CANCEL_ALERT_TRY) alert(change, 'order_unresolved', `Agreement ${agreement.id} is still billable after ${tries - 1} cancellations`, now, sub);
  change.writes.push(attempt);
  due(change.subscriber, agreement.cancelAtMs);
  return { change, attempt };
}

/**
 * The app answered a delivery. Access advances here and only here. `returnedAtMs` is when the whole
 * sale went back, if it did: a grant made before that ends at once, and a new one was refused.
 */
export function saleDelivered(before: Subscriber, fact: PaymentFact, result: GrantResult | null, returnedAtMs: number | null, detail: string, now: number, policy: SubscriptionPolicy): Change | null {
  const { sequence, period } = fact.subscription!;
  const change = edit(before);
  const sub = change.subscriber.subscriptions[sequence - 1];
  const sale = sub.agreement!.sales.find((known) => known.id === fact.payment.paymentId)!;
  if (sale.decision !== 'granted' || sale.delivered) return null;
  if (returnedAtMs !== null && result !== 'granted') sale.decision = 'refunded';
  else if (result === 'blocked') {
    sale.decision = 'held';
    change.writes.push({ ...fact, version: fact.version + 1, disposition: { status: 'held', hold: { reason: 'blocked', attempt: sale.deliveries, detail, heldAtMs: now, resolution: null } } });
    alert(change, 'payment_held', detail, now, sub, sale.id);
  } else {
    sale.delivered = true;
    if (result === 'superseded') owe(change, sub, fact.id, 'superseded', 'superseded', now);
    sub.status = 'live';
    sub.endedReason = null;
    sub.periods.push({ index: period!, paymentKey: fact.id, admittedAtMs: sale.decidedAtMs! });
    sub.paidEndMs = Math.max(sub.paidEndMs ?? 0, sale.endMs!);
    if (returnedAtMs !== null) periodReversed(sub, fact.id, returnedAtMs, now);
  }
  finishAgreement(change, sub, now, policy);
  // The next sale may be waiting for this answer.
  if (settled(sale) || sale.decision === 'held') wakeAgreement(change, sub, now);
  return change;
}

export function wakeAgreement(change: Change, sub: Subscription, now: number) {
  const agreement = sub.agreement!;
  if (agreement.id === null) return;
  agreement.nextReadAtMs = now;
  due(change.subscriber, now);
}

/**
 * A booked refund ends the sale it returns, unless it was delivered: the period rules then apply.
 * While a delivery has no answer, only the app knows whether it granted, and that answer decides.
 */
export function saleReversed(sub: Subscription, paymentId: string, now: number) {
  const sale = sub.agreement?.sales.find((known) => known.id === paymentId);
  if (!sale || sale.delivered) return;
  if (sale.decision !== 'granted') sale.decision = 'refunded';
  sub.agreement!.nextReadAtMs = now;
}

export function saleOf(subscriber: Subscriber | null | undefined, fact: PaymentFact) {
  const link = fact.subscription;
  const sub = link && subscriber?.subscriptions[link.sequence - 1];
  const sale = sub?.agreement?.sales.find((known) => known.id === fact.payment.paymentId);
  return sub && sale ? { sub, sale } : null;
}

/** The id of a subscription payment's last delivery. */
export function lastDeliveryId(subscriber: Subscriber | null | undefined, fact: PaymentFact): string {
  return periodPaidId(fact.id, Math.max(1, saleOf(subscriber, fact)?.sale.deliveries ?? 1));
}

/** The sale of a held fact when the owner may still grant it. A late sale is only ever returned. */
export function grantableSale(subscriber: Subscriber | null | undefined, fact: PaymentFact): { sub: Subscription; sale: AgreementSale } | null {
  const found = saleOf(subscriber, fact);
  const hold = fact.disposition.status === 'held' ? fact.disposition.hold : null;
  if (!found || !hold || hold.resolution || found.sale.decision !== 'held' || hold.reason === 'late' || subscriber!.erasedAtMs !== null) return null;
  const { sub, sale } = found;
  // It would run beside the other one.
  if (otherPurchases(subscriber!, sub).length) return null;
  return sale.status === 'completed' && sale.refundSeenAtMs === null && !priceMismatch(fact.payment, sub.plan) && !fact.disputedMinor && !reversedMinor(fact) ? found : null;
}

/** The owner's decision on a held sale. The caller has just read the agreement. */
export function resolveSale(
  before: Subscriber, fact: PaymentFact, page: Checkout, action: 'fulfilled' | 'dismissed', note: { by: string; note: string }, events: ProviderEvent[], now: number, policy: SubscriptionPolicy
): Change | null {
  const link = fact.subscription;
  if (!link || fact.disposition.status !== 'held' || fact.disposition.hold.resolution) return null;
  const change = edit(before);
  const sub = change.subscriber.subscriptions[link.sequence - 1];
  const sale = sub?.agreement?.sales.find((known) => known.id === fact.payment.paymentId);
  if (!sale || sale.decision !== 'held') return null;
  if (action === 'fulfilled') {
    if (!grantableSale(change.subscriber, fact)) return null;
    sale.ownerGrantAtMs = now;
    // Each blocking event must have been looked at first.
    if (returnedMoney(sale, events)) return null;
    // The provider's answers may still agree on the end. After that the owner accepts the longest period.
    if (sale.endMs === null && now - sale.atMs < COUNTER_LAG_MS) return null;
    sale.endMs ??= sale.atMs + 31 * DAY;
    if (link.period === 0 && page.winningPaymentId === null)
      change.writes.push({ ...page, version: page.version + 1, state: 'paid', closedReason: null, winningPaymentId: sale.id, nextCheckAtMs: null, updatedAtMs: now });
    deliver(change, sub, sale, link.period!, fact.id, now);
  } else {
    sale.decision = 'dismissed';
    sale.decidedAtMs = now;
  }
  const resolution = { action, by: note.by, note: note.note, atMs: now };
  change.writes.push({ ...fact, version: fact.version + 1, disposition: { status: 'held', hold: { ...fact.disposition.hold, resolution } } });
  finishAgreement(change, sub, now, policy);
  wakeAgreement(change, sub, now);
  return change;
}

/** Run inside the grant transaction. Evidence stored since the sale was admitted still stops the grant. */
export async function saleMayBeGranted(fact: PaymentFact, reader: GrantReader): Promise<boolean> {
  const found = fact.subscription ? saleOf(await reader.get('subscriber', fact.subscription.subjectId), fact) : null;
  if (!found) return false;
  const { sub, sale } = found;
  if (sale.decision !== 'granted' || !fact.succeeded || fact.disputedMinor || reversedMinor(fact)) return false;
  return !returnedMoney(sale, await reader.eventsForOrder(fact.account, sub.agreement!.id!, sale.id));
}
