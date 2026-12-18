import type { PaymentFact, PaymentsRecord } from './records.js';
import { movement, type Movement, type Reversal, type ReversalProof } from './reversals.js';
import type { PaymentsStorage } from './storage.js';
import { start } from './reversal-record.js';

function matches(hold: Reversal, candidate: Movement) {
  const opened = hold.openingProof ?? hold.proof;
  return opened && candidate.effectiveAtMs != null && candidate.effectiveAtMs >= opened.effectiveAtMs &&
    candidate.amountMinor === (hold.expectedMinor ?? hold.amountMinor);
}

function close(f: PaymentFact, hold: Reversal, now: number, movementId?: string) {
  f.disputedMinor -= hold.amountMinor;
  hold.state = 'closed';
  hold.decidedAtMs = now;
  hold.nextCheckAtMs = null;
  if (movementId) hold.movementId = movementId;
}

// Each movement can release at most one buyer resolution.
export async function matchMovement(db: PaymentsStorage, f: PaymentFact, r: Reversal, writes: PaymentsRecord[], now: number) {
  const candidate = movement(r.id, r.proof!);
  for (const id of f.awaitingMoney ?? []) {
    const hold = await db.get('reversal', id);
    if (!hold || hold.state !== 'open' || hold.paymentKey !== f.id || !matches(hold, candidate)) continue;
    const next = { ...hold, version: hold.version + 1 };
    close(f, next, now, r.id);
    f.awaitingMoney = f.awaitingMoney!.filter(key => key !== id);
    writes.push(next);
    return;
  }
  (f.unmatchedMovements ??= []).push(candidate);
}

export function observeDispute(
  f: PaymentFact, old: Reversal | null, id: string, at: number,
  state: 'open' | 'seller' | 'buyer', proof: ReversalProof, expectedMinor?: number
) {
  if (proof.amountMinor > f.payment.amountMinor || (old && old.amountMinor !== proof.amountMinor)) return null;
  if (old && (state === 'open' || old.proof)) return { record: old, writes: [] };
  if (expectedMinor !== undefined && (!Number.isSafeInteger(expectedMinor) || expectedMinor <= 0 || expectedMinor > proof.amountMinor))
    return null;
  const record = old ? { ...old, version: old.version + 1 }
    : start(f, id, 'chargeback', { ...proof, reason: 'dispute' }, at);
  if (!old) f.disputedMinor += record.amountMinor;
  if (state === 'open') record.openingProof = proof;
  else {
    record.proof = proof;
    if (state === 'seller') close(f, record, at);
    else {
      if (expectedMinor !== undefined) record.expectedMinor = expectedMinor;
      const match = f.unmatchedMovements?.find(m => matches(record, m));
      if (match) {
        close(f, record, at, match.id);
        f.unmatchedMovements = f.unmatchedMovements!.filter(m => m !== match);
      } else {
        (f.awaitingMoney ??= []).push(id);
        record.nextCheckAtMs = at;
      }
    }
  }
  if (!Number.isSafeInteger(f.disputedMinor)) return null;
  return { record, writes: [f, record] };
}
