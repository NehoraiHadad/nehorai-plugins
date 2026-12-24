import { agreementUndecided } from './agreements.js';
import { DAY } from './periods.js';
import type { PaymentFact } from './records.js';
import { normalizePayment } from './reversals.js';
import { accountOf, sameAccount } from './storage.js';
import type { PendingPayment, Subscriber, Subscription, SubscriptionStorage } from './subscriptions.js';

/**
 * How long after its date a paid renewal may still be on its way to being admitted: the morning
 * scan and the judging of what it found take hours. An agreement must have been read this long
 * after its paid time ended. An app that tells the customer waits this long first.
 */
export const RENEWAL_SETTLING_MS = DAY;

/** Listed or charged, not decided yet. */
export interface RenewalMoneyInFlight {
  /** Every payment the account scans listed and nobody judged (`nextCheckAtMs` set). */
  unjudged: readonly PendingPayment[];
  /** Every payment held for a person. */
  held: readonly PaymentFact[];
}

/**
 * - `not_due`: paid for now, stopped, ended, or never started.
 * - `undecided`: the paid time is over, but the renewal may well be charged already.
 * - `past_due`: the paid time is over and nothing was charged for the renewal.
 */
export type RenewalStanding = 'not_due' | 'undecided' | 'past_due';

/** Null when more than `limit` payments of either kind are open: then no renewal is surely unpaid. */
export async function readRenewalMoney(
  storage: Pick<SubscriptionStorage, 'duePending' | 'openHolds'>,
  limit = 1_000
): Promise<RenewalMoneyInFlight | null> {
  const [unjudged, held] = await Promise.all([
    storage.duePending(Number.MAX_SAFE_INTEGER, limit + 1),
    storage.openHolds(limit + 1),
  ]);
  return unjudged.length > limit || held.length > limit ? null : { unjudged, held };
}

/** Live, not stopped, and the paid time is over. Only then does `renewalStanding` need the money in flight. */
export function renewalOverdue(sub: Subscription, nowMs: number): boolean {
  return sub.status === 'live' && sub.stop === null && sub.paidEndMs !== null && nowMs > sub.paidEndMs;
}

/** `money` null (it could not all be read) never reads as `past_due`, except for an agreement, which carries its own answer. */
export function renewalStanding(subscriber: Subscriber, sub: Subscription, nowMs: number, money: RenewalMoneyInFlight | null): RenewalStanding {
  if (!renewalOverdue(sub, nowMs)) return 'not_due';
  return undecided(subscriber, sub, money) ? 'undecided' : 'past_due';
}

/**
 * Whether this customer's money since the paid time ended has arrived or may have.
 * - Listed: the scan advances `completeThroughMs` when it stores a row, and judging comes later,
 *   up to days later for a payment the provider shows as unsure.
 * - Held: the customer paid. The renewal waits for the owner, not for a new card.
 */
function undecided(subscriber: Subscriber, sub: Subscription, money: RenewalMoneyInFlight | null): boolean {
  const paidEndMs = sub.paidEndMs!;
  if (sub.agreement) return agreementUndecided(sub.agreement, paidEndMs + RENEWAL_SETTLING_MS);
  if (money === null) return true;
  const own = accountOf(subscriber, sub);
  return (
    money.unjudged.some(
      (p) => p.nextCheckAtMs !== null && sameAccount(p.account, own) && p.customerId === sub.customerId && p.firstSeenAtMs >= paidEndMs
    ) ||
    money.held.some((fact) => {
      const { disposition, subscription } = fact;
      if (disposition.status !== 'held' || disposition.hold.resolution !== null) return false;
      if (!sameAccount(fact.account, own) || fact.recordedAtMs < paidEndMs || !normalizePayment(fact).succeeded) return false;
      return subscription
        ? subscription.subjectId === subscriber.id && subscription.sequence === sub.sequence
        : fact.payment.customerId === sub.customerId;
    })
  );
}
