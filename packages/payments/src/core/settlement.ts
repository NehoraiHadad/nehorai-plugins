import { hasUndecidedPayment } from './decide.js';
import type { Checkout, PaymentFact } from './records.js';
import { fullyReversed } from './reversals.js';
import type { Agreement } from './subscriptions.js';

/**
 * What a checkout came to, decided here once for every provider and kind of order. A return page only words it.
 * - `open`: the page may still be paid, and a whole read shows no payment.
 * - `unreachable`: the provider could not be read whole just now. Nothing is concluded.
 * - `confirming`: money may have moved. Never offer to pay again.
 * - `held`: a payment waits for a person, goes back, or went back.
 * - `paid`: paid and delivered.
 * - `unpaid`: closed without a payment.
 */
export type SettlementState = 'open' | 'unreachable' | 'confirming' | 'held' | 'paid' | 'unpaid';

export interface Settlement {
  checkout: Checkout;
  state: SettlementState;
  /** The winning grant finished, including when another worker delivered it. */
  fulfilled: boolean;
}

interface Seen {
  checkout: Checkout;
  winner: PaymentFact | null;
  fulfilled: boolean;
  /** A capture this checkout sent is not yet proven by a read. */
  capturing: boolean;
  /** The agreement that decides this page, when one does. */
  agreement: Agreement | null;
}

const refused = (fact: PaymentFact | null) => fact?.disposition.status === 'held' && fact.disposition.hold.resolution?.action !== 'fulfilled';

export function settlementState({ checkout, winner, fulfilled, capturing, agreement }: Seen): SettlementState {
  if (fulfilled) return 'paid';
  if (refused(winner) || (winner && fullyReversed(winner))) return 'held';
  if (checkout.state === 'paid' || hasUndecidedPayment(checkout)) return 'confirming';
  if (checkout.closedReason === 'held' || [...checkout.payments, ...(agreement?.sales ?? [])].some((seen) => seen.decision === 'held')) return 'held';
  if (checkout.state === 'closed') return 'unpaid';
  if (capturing) return 'confirming';
  if (agreement) {
    if (agreement.readAtMs === null || agreement.unreadableSinceMs !== null) return 'unreachable';
    return agreement.status === 'approval_pending' ? 'open' : 'confirming';
  }
  return checkout.lastReadAtMs !== null && checkout.lastReadComplete ? 'open' : 'unreachable';
}
