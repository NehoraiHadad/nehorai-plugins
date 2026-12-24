/**
 * The records of the shared payments core. Every app keeps the same ones, in its own database.
 *
 * They are plain JSON: numbers are integers, times are epoch milliseconds, "none" is null and
 * never undefined. Each has a `type`, an `id` and a `version`; see storage.ts for what the
 * version means.
 */

import type { PaymentBalance, Reversal, ReversalClaim, ReversedTask } from './reversals.js';
import type { GrantResult, Owed, PendingPayment, RenewalEvidence, Scan, Subscriber, SubscriptionTask } from './subscriptions.js';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/**
 * The account money is paid into. A test organization is another `merchantAccount`, so its
 * payments never share a key with live ones. Neither part may contain ":".
 */
export interface ProviderAccount {
  /** Provider kind, e.g. "sumit" or "paypal". PayPal remains manual-only after deregistration. */
  provider: string;
  merchantAccount: string;
}

/**
 * One purchase, as the app priced it from its catalog. Frozen on the checkout: settling compares
 * with this, never with today's catalog. A changed purchase is a new order with a new id.
 */
export interface Order {
  /** The app's own order id: 1 to 64 of A-Z a-z 0-9 _ - */
  id: string;
  /** What is sold ("credit_pack", "game_unlock"): the app's handlers switch on it. */
  kind: string;
  /** Who owns it (a user, a project): the app checks it before showing a checkout to anyone. */
  subjectId: string;
  /** In the currency's minor unit, a positive integer. */
  amountMinor: number;
  /** ISO 4217, upper case. */
  currency: string;
  /**
   * What to do with a payment that appears after the order closed unpaid: `grant` when nothing was
   * released meanwhile (credits), `hold` when it may have been (a print reservation).
   */
  latePayment: 'grant' | 'hold';
  /** What the app needs to fulfil it, frozen (credits to grant, the game to unlock). */
  details: JsonObject;
}

/** A provider payment in the core's terms. The adapter builds it; apps never see provider shapes. */
export interface ProviderPayment {
  /** The provider's own id of the payment, read from the payment itself and never from a URL. */
  paymentId: string;
  /** Adapter evidence needed to compare a renewal listing with a later lookup, even after a restart. */
  listingEvidence?: string;
  amountMinor: number;
  currency: string;
  /** When it was made, as the provider wrote it. */
  date: string | null;
  /** The provider customer it names; null when the provider has no such thing. */
  customerId: string | null;
  /** The saved method used for this payment. */
  paymentMethodId: string | null;
  documentId: string | null;
}

/**
 * What one listing shows a payment as.
 * - `succeeded` / `declined`: definite, judged by the adapter from a payment it read whole.
 * - `unsure`: it may or may not have moved money. Nothing is decided on it.
 */
export type Shown = 'succeeded' | 'declined' | 'unsure';

/** A payment carrying a checkout's reference, with everything seen of it so far. */
export interface SeenPayment {
  payment: ProviderPayment;
  /** What the newest listing that showed it says; `unsure` when two read at once disagree. */
  shown: Shown;
  shownAtMs: number;
  /** Some listing showed it succeeded. It sticks: a later "declined" is then a contradiction. */
  everSucceeded: boolean;
  /**
   * Set once and final: it won the checkout, it is held, or it is already recorded under
   * another checkout (`elsewhere`). The payment then keeps the facts it was decided on.
   */
  decision: null | 'fulfilled' | 'held' | 'elsewhere';
}

/**
 * - `opening`: recorded before the provider is asked for a page. Nobody has a link yet.
 * - `open`: the buyer may have the link.
 * - `paid`: one payment won. Delivery can still be blocked.
 * - `closed`: over without one, see `closedReason`. Late or manually accepted payments can still win.
 */
export type CheckoutState = 'opening' | 'open' | 'paid' | 'closed';

export type ClosedReason =
  /** The page expired and a complete listing read well after that shows no payment. */
  | 'unpaid'
  /** The provider refused to open the page, or opened one for another amount. No link was shown. */
  | 'not_opened'
  /** A newer checkout of the same order replaced it. */
  | 'superseded'
  | 'canceled'
  /** A payment needed review. The close effect waits for the final decision. */
  | 'held';

/** One hosted payment page for one order. */
export interface Checkout {
  type: 'checkout';
  /** `<order id>.<sequence>` */
  id: string;
  version: number;
  account: ProviderAccount;
  /** Sent to the provider and written by it on every payment made on the page. Names one checkout. */
  reference: string;
  order: Order;
  /** 1 for the order's first checkout. A new one supersedes the one before it. */
  sequence: number;
  readMarkClosed?: boolean;
  page: { providerOrderId?: string; ownerDecidedAtMs?: number; url: string | null; openedAtMs: number; expiresAtMs: number };
  state: CheckoutState;
  closedReason: ClosedReason | null;
  payments: SeenPayment[];
  winningPaymentId: string | null;
  /** Present after an operator authorizes another attempt at a blocked delivery. */
  fulfilKey?: string;
  /** Every customer any listing named on a payment here. More than one: nothing is granted. */
  customerIds: Array<string | null>;
  /** When the newest listing applied was read, and whether it was complete. */
  lastReadAtMs: number | null;
  lastReadComplete: boolean;
  /** Since when no complete listing was read, and whether a person was told of this run. */
  incompleteSinceMs: number | null;
  incompleteAlerted: boolean;
  /** When the sweep looks next; null once nothing is left to watch. */
  nextCheckAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

/**
 * One change asked of a provider, recorded before the call is made. `id` is the operation's key,
 * so a second worker cannot start the same operation. A crash leaves `sent`, which means the same
 * as `unknown`: it may have happened, and only evidence from the provider resolves it.
 */
export interface ProviderAttempt {
  type: 'attempt';
  id: string;
  version: number;
  account: ProviderAccount;
  /** "open_page", "create_order", "cancel_order", "cancel_agreement" and so on. */
  operation: string;
  /** Exactly what was asked, frozen. Recovery uses this and never current settings. */
  terms: JsonObject;
  state: 'sent' | 'succeeded' | 'failed' | 'unknown';
  /** The provider's ids named by the answer, whatever the answer was. */
  providerIds: Record<string, string>;
  error: { kind: string; message: string } | null;
  cause?: 'owner' | 'provider';
  owner?: OwnerNote;
  confirmedAtMs?: number;
  sentAtMs: number;
  answeredAtMs: number | null;
}

export type HoldReason =
  | 'blocked'
  /** The checkout already has its payment. */
  | 'duplicate'
  | 'wrong_amount'
  /** It arrived after the checkout closed (its `closedReason` says how). */
  | 'late'
  /** Listings contradict each other, or never settled whether it moved money. */
  | 'unclear';

/** A payment kept and not fulfilled: a person refunds it or decides otherwise. */
export interface Hold {
  reason: HoldReason;
  /** Last refused delivery, shared by all leases of that attempt. */
  attempt?: number;
  /** The app's reason for blocking delivery. */
  detail?: string;
  heldAtMs: number;
  resolution: null | { action: 'refunded' | 'charged_back' | 'fulfilled' | 'dismissed'; by: string; note: string; atMs: number };
}

/** What became of a payment. */
export type Disposition = { status: 'declined' } | { status: 'fulfilled' } | { status: 'held'; hold: Hold };

/**
 * One payment that moved money, or may have, and what was done with it. `id` is its identity
 * across the whole database ({@link paymentKey}), so a payment is decided once, for one checkout.
 */
export interface PaymentFact extends PaymentBalance {
  type: 'payment';
  id: string;
  version: number;
  account: ProviderAccount;
  payment: ProviderPayment;
  /** The checkout it was made on; null for a payment that is not a checkout's (a renewal). */
  checkoutId: string | null;
  /** Absent on older checkout records. */
  subscription?: { subjectId: string; sequence: number; period: number | null } | null;
  evidence?: RenewalEvidence;
  disposition: Disposition;
  recordedAtMs: number;
}

/** One point lookup per provider account. A claim defers retries even if the worker dies. */
export interface ProviderActivity {
  type: 'providerActivity';
  id: string;
  version: number;
  lastSuccessAtMs: number | null;
  retryAtMs: number | null;
}

export interface Alert {
  account?: ProviderAccount;
  /** Absent on older effects or when the alert cannot be attributed. */
  subjectId?: string;
  orderId?: string;
  orderKind?: string;
  paymentKey?: string;
  owedKind?: Owed['kind'];
  reason:
    | 'provider_rejected'
    | 'provider_event'
    | 'event_overdue'
    | 'read_stuck'
    | 'capture_pending'
    | 'owed'
    | 'delivery_conflict'
    | 'recovery_incomplete'
    | 'reversal_due'
    | 'reversal_conflict'
    | 'payment_held'
    /** A payment carrying this checkout's reference is already recorded under another one. */
    | 'payment_recorded_elsewhere'
    /** No complete listing for hours: the checkout cannot be settled. */
    | 'listing_incomplete'
    /** The provider opened a page for another amount. The link was not shown. */
    | 'wrong_page'
    /** An effect keeps failing. */
    | 'effect_failing'
    | 'first_payment_time_missing'
    | 'order_missing'
    | 'order_unexpected'
    | 'order_unresolved'
    | 'order_failed'
    | 'terms_mismatch'
    | 'late_grant'
    | 'renewal_unattributed';
  checkoutId: string | null;
  paymentId: string | null;
  detail: string;
}

/** Something the app must do, with everything it needs: nothing is read again when it runs. */
export type EffectTask =
  | ReversedTask
  | SubscriptionTask
  | { kind: 'fulfil'; attempt?: number; checkoutId: string; order: Order; account: ProviderAccount; payment: ProviderPayment }
  | { kind: 'close'; checkoutId: string; order: Order; reason: ClosedReason }
  | { kind: 'alert'; alert: Alert };

/**
 * An outbox entry, run until it succeeds. Decisions commit their effects together,
 * except for the best-effort daily provider refusal alert. It may run more than once, so the app's handler is idempotent on `id`.
 */
export interface Effect {
  type: 'effect';
  id: string;
  version: number;
  task: EffectTask;
  /** When it may run next; null once done. While a worker runs it, this is the end of its lease. */
  dueAtMs: number | null;
  /** How many times it was started. */
  tries: number;
  lastError: string | null;
  createdAtMs: number;
  doneAtMs: number | null;
  result?: GrantResult | null;
}

export type PaymentsRecord =
  | ProviderEvent
  | ReadMark
  | Checkout
  | ProviderAttempt
  | ProviderActivity
  | PaymentFact
  | Effect
  | Subscriber
  | Scan
  | PendingPayment
  | Reversal
  | ReversalClaim;
export type RecordType = PaymentsRecord['type'];
export type RecordOf<T extends RecordType> = Extract<PaymentsRecord, { type: T }>;

/** A payment's identity: account and id, so two accounts' equal ids stay two payments. */
export function paymentKey(account: ProviderAccount, paymentId: string): string {
  return `${account.provider}:${account.merchantAccount}:${paymentId}`;
}

/** What a payment key names, or null when it is not one. The payment id may itself hold a colon. */
export function parsePaymentKey(key: string): { account: ProviderAccount; paymentId: string } | null {
  const [provider, merchantAccount, ...rest] = key.split(':');
  const paymentId = rest.join(':');
  return provider && merchantAccount && paymentId ? { account: { provider, merchantAccount }, paymentId } : null;
}

/** An order's checkouts are numbered from 1. */
export function checkoutId(orderId: string, sequence: number): string {
  return `${orderId}.${sequence}`;
}

/** `<app>:<checkout id>`: apps sharing one provider account tell their payments apart by prefix. */
export function checkoutReference(app: string, checkoutId: string): string {
  return `${app}:${checkoutId}`;
}

/** The checkout id a reference names, or null when it is not one of this app's. */
export function parseCheckoutReference(app: string, reference: unknown): string | null {
  if (typeof reference !== 'string' || !reference.startsWith(`${app}:`)) return null;
  const id = reference.slice(app.length + 1);
  return /^[A-Za-z0-9_-]{1,64}\.[1-9][0-9]{0,8}$/.test(id) ? id : null;
}

export interface OwnerNote {
  by: string;
  note: string;
  atMs: number;
}
export interface ReturnEvidence {
  digest: string;
  captureId?: string;
  refundId?: string;
  amountMinor?: number;
  currency?: string;
}
export interface ProviderEvent extends Partial<ReturnEvidence> {
  type: 'providerEvent';
  version: number;
  id: string;
  account: ProviderAccount;
  orderId?: string;
  disputeId?: string;
  captureIds?: string[];
  source: 'read' | 'webhook';
  eventType: string;
  kind: 'refund' | 'dispute' | 'reversal' | 'other';
  providerTimeMs?: number;
  receivedAtMs: number;
  handled?: OwnerNote & { bookingId?: string };
}
export type ProviderEventInput = Omit<ProviderEvent, 'type' | 'version' | 'receivedAtMs' | 'handled'>;
export interface ReadMark {
  type: 'readMark';
  id: string;
  version: number;
  account: ProviderAccount;
  orderId: string;
  checkoutId: string;
  openedAtMs: number;
  closedAtMs?: number;
  owner?: OwnerNote;
}
