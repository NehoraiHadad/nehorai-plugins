import { pastItem } from './resume.js';
import { available, priceMismatch, type HoldRefusal } from './holds.js';
import { normalizePayment, initialBalance } from './reversals.js';
import { alertEffect } from './effects.js';
import { alert, edit, grant, owe, publish, type Change } from './lifecycle.js';
import { accountOf, sameAccount } from './storage.js';
import { DAY, HOUR, instant, periodAt } from './periods.js';
import type { Hold, HoldReason, PaymentFact, PaymentsRecord } from './records.js';
import type { PendingPayment, RenewalEvidence, RenewalLookup, Subscriber, Subscription, SubscriptionPolicy } from './subscriptions.js';

export const overrides = ['terms', 'period', 'evidence'] as const;
export type Override = (typeof overrides)[number];

const proven = (lookup: RenewalLookup) => lookup.shown === 'succeeded' || lookup.shown === 'declined';

function namesOrder({ lookup, recurringItemIds }: RenewalEvidence, sub: Subscription) {
  const id = sub.order!.recurringItemId;
  return (
    id !== null &&
    recurringItemIds.length === 1 &&
    recurringItemIds[0] === id &&
    lookup.recurringItemIds.every((other) => other === id) &&
    lookup.payment.customerId === sub.customerId
  );
}

/** A charge made before the stop was paid for, even if we learn of it after the end. A newer purchase replaces it. */
function tooLate(s: Subscriber, sub: Subscription, at: number | null) {
  if (s.erasedAtMs !== null || (sub.stop && at !== null && at >= sub.stop.atMs)) return true;
  const replaced = s.subscriptions.some((other) => other.sequence > sub.sequence && other.endedReason !== 'not_paid');
  return sub.status === 'ended' && (at === null || !sub.stop || replaced);
}

function judge(s: Subscriber, sub: Subscription, evidence: RenewalEvidence, period: number | null, override?: Override): HoldReason | null {
  const { listed, lookup, recurringItemIds } = evidence;
  const p = lookup.payment;
  const order = sub.order!;
  const terms = order.terms!;
  const at = instant(p.date);
  if (lookup.shown !== 'succeeded') return 'unclear';
  if ([...recurringItemIds, ...lookup.recurringItemIds].some(id => pastItem(sub, id))) return 'unclear';
  if (!order.recurringItemId || !recurringItemIds.includes(order.recurringItemId)) return 'unclear';
  if (tooLate(s, sub, at)) return 'late';
  if (sub.stop && (at === null || instant(listed.payment.date) !== at)) return 'unclear';
  if (override !== 'evidence' && (listed.shown === 'declined' || !namesOrder(evidence, sub))) return 'unclear';
  if (order.termsMismatch && override !== 'terms') return 'unclear';
  if (period === null || (override !== 'period' && (at === null || periodAt(sub.schedule!, at) !== period))) return 'unclear';
  if (period < sub.periods.length) return 'duplicate';
  if (period !== sub.periods.length) return 'unclear';
  if (priceMismatch(p, terms)) return 'wrong_amount';
  return null;
}

function admit(change: Change, sub: Subscription, fact: PaymentFact, period: number, now: number, policy: SubscriptionPolicy) {
  const paymentMethodId = fact.payment.paymentMethodId ?? fact.evidence!.listed.payment.paymentMethodId;
  if (paymentMethodId) sub.paymentMethodId = paymentMethodId;
  // publish() ends it again once the paid time is over.
  sub.status = 'live';
  sub.endedReason = null;
  grant(change, sub, fact.id, period, now);
  publish(change, sub, now, policy);
}

export function renewalCandidates(customers: Subscriber[], { account, customerId, recurringItemIds }: PendingPayment) {
  const subscriptions = customers.flatMap(s =>
    s.subscriptions.flatMap(sub => sub.customerId === customerId && sub.order?.terms && sameAccount(accountOf(s, sub), account) ? [{ s, sub, order: sub.order }] : [])
  );
  const bound = subscriptions.filter(({ sub, order }) =>
    recurringItemIds.some(id => id === order.recurringItemId || pastItem(sub, id)));
  if (bound.length) return bound;
  // An observed id can route a payment to review. Only a binding can authorize a grant.
  return subscriptions.filter(({ order }) =>
    recurringItemIds.some(id => order.observedIds?.includes(id) || order.resolution?.ids.includes(id))
  );
}

export function decidePayment(
  before: PendingPayment,
  customers: Subscriber[],
  read: RenewalLookup | null,
  previous: PaymentFact | null,
  now: number,
  policy: SubscriptionPolicy,
  readAtMs = now
): PaymentsRecord[] {
  if (before.nextCheckAtMs === null) return [];
  // Only an undecided renewal may replace its earlier evidence.
  if (previous && (normalizePayment(previous).succeeded || !previous.evidence || proven(previous.evidence.lookup))) {
    return [{ ...before, version: before.version + 1, nextCheckAtMs: null }];
  }
  const aged = now >= before.firstSeenAtMs + 7 * DAY;
  const pending: PendingPayment = { ...before, version: before.version + 1, nextCheckAtMs: now + (aged ? DAY : HOUR) };
  const writes: PaymentsRecord[] = [pending];
  const { seen, recurringItemIds, id, account } = pending;
  const { paymentId } = seen.payment;
  const candidates = renewalCandidates(customers, pending);
  if (candidates.length !== 1) {
    if (!pending.unattributedAlerted) {
      pending.unattributedAlerted = true;
      writes.push(
        alertEffect(`unattributed:${id}`, { reason: 'renewal_unattributed', paymentKey: id, checkoutId: null, paymentId, detail: id }, now)
      );
    }
    return writes;
  }
  // A payment nobody could read for a week needs a person, like one SUMIT stays unsure about.
  const lookup = read ?? (aged ? { payment: seen.payment, shown: 'unsure' as const, recurringItemIds, reference: null } : null);
  if (!lookup || lookup.payment.paymentId !== paymentId) return writes;
  if (!proven(lookup) && (previous || (lookup.shown === 'unsure' && !aged))) return writes;
  const { s, sub: original } = candidates[0];
  const change = edit(s);
  const sub = change.subscriber.subscriptions[original.sequence - 1];
  // Whether a newer purchase replaces this one is known once its checkout is paid or closed.
  if (sub.status === 'ended' && s.subscriptions.at(-1)!.status === 'awaiting_first_payment') return writes;
  const evidence: RenewalEvidence = { listed: seen, recurringItemIds, lookup, readAtMs };
  const at = instant(lookup.payment.date);
  const period = at === null ? null : periodAt(sub.schedule!, at);
  const fact: PaymentFact = {
    type: 'payment',
    ...initialBalance(lookup.shown === 'succeeded'),
    id,
    account,
    version: (previous?.version ?? 0) + 1,
    payment: lookup.payment,
    checkoutId: null,
    subscription: { subjectId: s.id, sequence: sub.sequence, period },
    evidence,
    recordedAtMs: now,
    disposition: { status: 'declined' },
  };
  if (proven(lookup)) pending.nextCheckAtMs = null;
  const declined = lookup.shown === 'declined' && !seen.everSucceeded && namesOrder(evidence, sub);
  if (!declined) {
    const reason = judge(change.subscriber, sub, evidence, period);
    if (reason || previous) {
      const hold = reason ?? 'unclear';
      fact.disposition = { status: 'held', hold: { reason: hold, heldAtMs: now, resolution: null } };
      if (hold === 'late') owe(change, sub, id, 'refund', 'late renewal', now, paymentId);
      else alert(change, 'payment_held', `${hold} renewal ${id}`, now, sub, paymentId);
    } else {
      fact.disposition = { status: 'fulfilled' };
      admit(change, sub, fact, period!, now, policy);
    }
  }
  return [...writes, fact, ...change.writes];
}

export function renewalRefusal(before: Subscriber, fact: PaymentFact, period: number, override: Override): HoldRefusal | null {
  const { subscription: link, disposition, evidence } = fact;
  if (!link || link.subjectId !== before.id || !evidence || disposition.status !== 'held' || disposition.hold.resolution) return 'unavailable';
  const sub = before.subscriptions[link.sequence - 1];
  const terms = sub?.order?.terms;
  if (!terms) return 'unavailable';
  const mismatch = priceMismatch(fact.payment, terms) ?? priceMismatch(evidence.lookup.payment, terms);
  if (mismatch) return mismatch;
  if (!available(fact) || disposition.hold.reason === 'late' || !overrides.includes(override)) return 'unavailable';
  return judge(before, sub, evidence, period, override) ? 'unavailable' : null;
}

export function admitHeld(
  before: Subscriber,
  fact: PaymentFact,
  period: number,
  override: Override,
  resolution: NonNullable<Hold['resolution']>,
  policy: SubscriptionPolicy
): { ok: true; writes: PaymentsRecord[] } | { ok: false; reason: HoldRefusal } {
  fact = normalizePayment(fact);
  const reason = renewalRefusal(before, fact, period, override);
  if (reason) return { ok: false, reason };
  const { subscription: link, disposition } = fact;
  if (!link || disposition.status !== 'held' || resolution.action !== 'fulfilled') return { ok: false, reason: 'unavailable' };
  const change = edit(before);
  const sub = change.subscriber.subscriptions[link.sequence - 1];
  admit(change, sub, fact, period, resolution.atMs, policy);
  change.writes.push({
    ...fact,
    version: fact.version + 1,
    subscription: { ...link, period },
    disposition: { status: 'held', hold: { ...disposition.hold, resolution } },
  });
  return { ok: true, writes: change.writes };
}
