import type { PaymentsStorage } from './storage.js';
import type { Order, PaymentFact, ProviderAccount } from './records.js';

export interface PaymentBalance {
  succeeded: boolean;
  reservedMinor: number;
  refundedMinor: number;
  disputedMinor: number;
  chargedBackMinor: number;
  reversalVersion: number;
}

export function initialBalance(succeeded: boolean): PaymentBalance {
  return { succeeded, reservedMinor: 0, refundedMinor: 0, disputedMinor: 0, chargedBackMinor: 0, reversalVersion: 0 };
}

// Older records have only the disposition and the evidence used to decide it.
export function normalizePayment(f: PaymentFact, everSucceeded = false): PaymentFact {
  const d = f.disposition;
  const hold = d.status === 'held' ? d.hold : null;
  const returned = hold?.resolution?.action === 'refunded';
  const succeeded =
    returned ||
    everSucceeded ||
    d.status === 'fulfilled' ||
    (f.evidence ? f.evidence.lookup.shown === 'succeeded' : !!hold && hold.reason !== 'unclear');
  return {
    ...f,
    succeeded: f.succeeded ?? succeeded,
    reservedMinor: f.reservedMinor ?? 0,
    disputedMinor: f.disputedMinor ?? 0,
    refundedMinor: f.refundedMinor ?? (returned ? f.payment.amountMinor : 0),
    chargedBackMinor: f.chargedBackMinor ?? 0,
    reversalVersion: f.reversalVersion ?? 0,
  };
}

export async function readPayment(storage: Pick<PaymentsStorage, 'get'>, id: string) {
  const stored = await storage.get('payment', id);
  if (!stored) return null;
  const checkout = stored.succeeded === undefined && stored.checkoutId ? await storage.get('checkout', stored.checkoutId) : null;
  return normalizePayment(stored, checkout?.payments.find((p) => p.payment.paymentId === stored.payment.paymentId)?.everSucceeded);
}

export function reversedMinor(payment: PaymentFact) {
  const f = normalizePayment(payment);
  return f.refundedMinor + f.chargedBackMinor;
}

export function fullyReversed(f: PaymentFact) {
  return reversedMinor(f) > 0 && reversedMinor(f) >= f.payment.amountMinor;
}

export function refundableBalance(payment: PaymentFact) {
  const f = normalizePayment(payment);
  return !f.succeeded || f.disputedMinor ? 0 : Math.max(0, f.payment.amountMinor - reversedMinor(f) - f.reservedMinor);
}

/** Whether a refund the owner made at the provider can still be recorded. A contradictory renewal is settled that way too. */
export function refundRecordable(payment: PaymentFact) {
  const f = normalizePayment(payment);
  const contradictory = f.disposition.status === 'held' && f.evidence?.lookup.shown === 'contradictory';
  return !f.reservedMinor && f.refundedMinor < f.payment.amountMinor && (f.succeeded || contradictory);
}

/** Whether a dispute can be opened, or an open one decided. */
export function chargebackRecordable(payment: PaymentFact, reversals: readonly Reversal[]) {
  const f = normalizePayment(payment);
  if (!f.succeeded) return false;
  return reversals.some((r) => r.kind === 'chargeback' && r.state === 'open') || f.chargedBackMinor + f.disputedMinor < f.payment.amountMinor;
}

export type RefundResult =
  | { ok: true; reversal: Reversal }
  | { ok: false; reason: 'refused' | 'reversed_handler_required' };

export interface RefundRequest {
  paymentKey: string;
  requestId: string;
  amountMinor: number;
  currency: string;
  by: string;
  reason: string;
}

/** References to restricted evidence, never the supporting files themselves. */
export interface ReversalProof {
  factVersion?: number;
  additional?: boolean;
  eventId?: string;
  by: string;
  reference: string;
  evidence: string;
  effectiveAtMs: number;
  amountMinor: number;
  currency: string;
}

export type CreditNoteDecision = { by: string } & ({ decision: 'not_required'; reason: string } | { decision: 'issued'; documentId: string });

export interface Reversal {
  type: 'reversal';
  id: string;
  version: number;
  account: ProviderAccount;
  paymentKey: string;
  kind: 'refund' | 'chargeback';
  state: 'requested' | 'sent' | 'unknown' | 'failed' | 'proven' | 'open' | 'won' | 'lost';
  /** Original instruction or dispute. The final principal is proof.amountMinor. */
  amountMinor: number;
  currency: string;
  requestedBy: string;
  reason: string;
  createdAtMs: number;
  claimed: { by: string; atMs: number } | null;
  withdrawn: { by: string; atMs: number } | null;
  openingProof: ReversalProof | null;
  proof: ReversalProof | null;
  decidedAtMs: number | null;
  creditNote: (CreditNoteDecision & { atMs: number }) | null;
  nextCheckAtMs: number | null;
}

export interface ReversalClaim {
  type: 'reversalClaim';
  id: string;
  version: number;
  reversalId: string;
}

export interface ReversedTask {
  kind: 'reversed';
  reversalId: string;
  reason: Reversal['kind'];
  paymentKey: string;
  currency: string;
  originalMinor: number;
  amountMinor: number;
  cumulativeMinor: number;
  reversalVersion: number;
  order: Order | null;
  subscription: Exclude<PaymentFact['subscription'], undefined>;
}

export interface RefundHandlers {
  /** Serialize with fulfil and periodPaid by paymentKey. Persist the cumulative target even before delivery. */
  reversed(task: ReversedTask & { key: string }): Promise<void | 'incomplete'>;
}
