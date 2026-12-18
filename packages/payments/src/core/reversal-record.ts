import { DAY } from './periods.js';
import type { PaymentFact, PaymentsRecord } from './records.js';
import { movement, type RefundRequest, type Reversal, type ReversalProof } from './reversals.js';

export function start(
  f: PaymentFact,
  id: string,
  kind: Reversal['kind'],
  input: Pick<RefundRequest, 'amountMinor' | 'currency' | 'by' | 'reason'>,
  now: number
): Reversal {
  return {
    type: 'reversal',
    id,
    version: 1,
    account: f.account,
    paymentKey: f.id,
    kind,
    state: kind === 'refund' ? 'requested' : 'open',
    requestedBy: input.by,
    reason: input.reason,
    amountMinor: input.amountMinor,
    currency: input.currency,
    createdAtMs: now,
    claimed: null,
    withdrawn: null,
    openingProof: null,
    proof: null,
    decidedAtMs: null,
    creditNote: null,
    nextCheckAtMs: now + DAY,
  };
}

export function initialRefunds(fact: PaymentFact, proofs: ReversalProof[], writes: PaymentsRecord[], now: number) {
  const { provider, merchantAccount } = fact.account;
  const prefix = provider + ':' + merchantAccount + ':';
  const hold = fact.disposition.status === 'held' && fact.disposition.hold;
  if (!hold || !fact.succeeded) throw Error('Refunds require a held payment');
  const ids = new Set<string>();
  for (const proof of proofs) {
    if (!proof.reference || ids.has(proof.reference) || proof.currency !== fact.payment.currency ||
        !Number.isSafeInteger(proof.amountMinor) || proof.amountMinor <= 0 ||
        proof.amountMinor > fact.payment.amountMinor - fact.refundedMinor) throw Error('Invalid observed refund');
    ids.add(proof.reference);
    const id = prefix + 'external:' + proof.reference;
    const record = start(fact, id, 'refund', { ...proof, reason: 'external refund' }, now);
    writes.push(
      { ...record, state: 'proven', proof, decidedAtMs: now },
      { type: 'reversalClaim', id: prefix + 'refund:' + proof.reference, version: 1, reversalId: id }
    );
    (fact.unmatchedMovements ??= []).push(movement(id, proof));
    fact.refundedMinor += proof.amountMinor;
    fact.reversalVersion++;
    if (fact.refundedMinor === fact.payment.amountMinor)
      hold.resolution = { action: 'refunded', by: proof.by, note: id, atMs: now };
  }
}
