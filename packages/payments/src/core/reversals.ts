import type { Order, PaymentFact, ProviderAccount } from './records.js';
import type { PaymentsStorage } from './storage.js';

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

export function reversedMinor(f: PaymentBalance) {
  return f.refundedMinor + f.chargedBackMinor;
}

export function fullyReversed(f: PaymentFact) {
  return reversedMinor(f) > 0 && reversedMinor(f) >= f.payment.amountMinor;
}

export function refundableBalance(f: PaymentFact) {
  return !f.succeeded || f.disputedMinor ? 0 : Math.max(0, f.payment.amountMinor - reversedMinor(f) - f.reservedMinor);
}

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

export interface ReversalStorage extends PaymentsStorage {
  dueReversals(nowMs: number, limit: number): Promise<Reversal[]>;
  reversalsForPayment(paymentKey: string): Promise<Reversal[]>;
}
