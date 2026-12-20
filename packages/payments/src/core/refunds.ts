import { DAY, HOUR } from './periods.js';
import { alertEffect } from './effects.js';
import type { PaymentFact, PaymentsRecord } from './records.js';
import type { SubscriptionPolicy } from './subscriptions.js';
import type { PaymentsStorage } from './storage.js';
import { applyReversal, mayHaveDelivered } from './apply-reversal.js';
import {
  refundableBalance,
  reversedMinor,
  type CreditNoteDecision,
  type RefundRequest,
  type RefundResult,
  type Reversal,
  type ReversalProof,
  readPayment,
} from './reversals.js';

function text(value: string) {
  return typeof value === 'string' && !!value && value.trim() === value;
}

// Copy only the attestation fields, before waiting on any storage read.
function attestation({ by, reference, evidence, effectiveAtMs, amountMinor, currency }: ReversalProof): ReversalProof {
  return { by, reference, evidence, effectiveAtMs, amountMinor, currency };
}

function valid(p: ReversalProof, now: number) {
  return (
    text(p.by) &&
    text(p.reference) &&
    text(p.evidence) &&
    Number.isSafeInteger(p.effectiveAtMs) &&
    p.effectiveAtMs <= now &&
    Number.isSafeInteger(p.amountMinor) &&
    p.amountMinor > 0
  );
}

function matches(r: Reversal, p: Pick<ReversalProof, 'amountMinor' | 'currency'>) {
  return r.amountMinor === p.amountMinor && r.currency === p.currency;
}

function sameProof(old: ReversalProof | null, p: ReversalProof) {
  return (
    old &&
    old.amountMinor === p.amountMinor &&
    old.reference === p.reference &&
    old.evidence === p.evidence &&
    old.effectiveAtMs === p.effectiveAtMs &&
    old.by === p.by
  );
}

function start(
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

function conflicting(f: PaymentFact) {
  return reversedMinor(f) + f.disputedMinor + f.reservedMinor > f.payment.amountMinor || !!(f.disputedMinor && f.reservedMinor);
}

function reminder(r: Reversal, reason: 'reversal_due' | 'reversal_conflict', now: number, prefix = '') {
  return alertEffect(`${prefix}${reason}:${r.id}:${r.version}`, { reason, paymentKey: r.paymentKey, checkoutId: null, paymentId: null, detail: r.id }, now);
}

export async function remindOperators(storage: PaymentsStorage, now: number, limit: number) {
  for (const r of await storage.dueReversals(now, limit)) {
    const next = { ...r, version: r.version + 1, nextCheckAtMs: now + DAY };
    if (next.state === 'sent') next.state = 'unknown';
    await storage.commit([next, reminder(next, 'reversal_due', now)]);
  }
}

const refused = { ok: false, reason: 'refused' } as const;
const needsRecovery = { ok: false, reason: 'reversed_handler_required' } as const;

type Decision = { record: Reversal; writes: PaymentsRecord[] } | null;
type Decide = (fact: PaymentFact, old: Reversal | null, id: string, at: number) => Promise<Decision>;
const replay = (record: Reversal) => ({ record, writes: [] });

export function manualRefunds(
  storage: PaymentsStorage,
  clock: () => number,
  hasHandler: boolean,
  policy?: SubscriptionPolicy,
  manual = (_: PaymentFact['account']) => false
) {
  // An operator may act only on a successful claim. A thrown commit is never retried here.
  async function update(
    key: { paymentKey: string; suffix: string } | { id: string },
    decide: Decide,
    desk?: ReversalProof
  ): Promise<RefundResult> {
    for (let n = 0; n < 5; n++) {
      // Read the balance first on creation. A racing replay must see either the old
      // available balance or the request that consumed it.
      const prior = 'id' in key ? await storage.get('reversal', key.id) : null;
      const paymentKey = 'paymentKey' in key ? key.paymentKey : prior?.paymentKey;
      if (!paymentKey) return refused;
      const fact = await readPayment(storage, paymentKey);
      if (!fact || !Number.isSafeInteger(fact.payment.amountMinor) || fact.payment.amountMinor <= 0) return refused;
      // A named external refund with an amount can settle a contradictory renewal.
      if (
        !fact.succeeded &&
        'suffix' in key &&
        key.suffix.startsWith('external:') &&
        fact.disposition.status === 'held' &&
        fact.evidence?.lookup.shown === 'contradictory'
      )
        fact.succeeded = true;
      if (!fact.succeeded) return refused;
      const { provider, merchantAccount } = fact.account;
      const id = 'id' in key ? key.id : `${provider}:${merchantAccount}:${key.suffix}`;
      const old = prior ?? (await storage.get('reversal', id));
      if (old && old.paymentKey !== paymentKey) {
        await storage.commit([reminder(old, 'reversal_conflict', clock(), 'mismatch:')]);
        return refused;
      }
      const needsHandler = !hasHandler && (await mayHaveDelivered(storage, fact));
      if (needsHandler && !old) return needsRecovery;
      const decision = await decide({ ...fact, version: fact.version + 1 }, old, id, clock());
      if (!decision) return refused;
      if (decision.writes.length) {
        if (needsHandler && old?.state !== decision.record.state && ['sent', 'lost', 'proven'].includes(decision.record.state))
          return needsRecovery;
        const next = decision.writes.find((w) => w.type === 'payment')!;
        if (manual(fact.account) && reversedMinor(next) > reversedMinor(fact) && !desk) return refused;
        if (manual(fact.account) && desk) {
          if (desk.factVersion !== fact.version || reversedMinor(next) > fact.payment.amountMinor) return refused;
          const refund = decision.record.kind === 'refund';
          const other = await storage.get(
            'reversal',
            provider + ':' + merchantAccount + (refund ? ':chargeback:' : ':external:') + desk.reference
          );
          if (other?.paymentKey === paymentKey) return refused;
          // Resolving this dispute is not a second booking of its own opening amount.
          const otherDisputes = fact.disputedMinor - (old?.state === 'open' ? old.amountMinor : 0);
          const addsMoney = reversedMinor(next) > reversedMinor(fact) || next.disputedMinor > fact.disputedMinor;
          if (addsMoney && (reversedMinor(fact) > 0 || otherDisputes > 0) && desk.additional !== true) return refused;
          if (desk.eventId) {
            const event = await storage.get('providerEvent', desk.eventId);
            if (!event || event.handled || event.account.provider !== provider || event.account.merchantAccount !== merchantAccount)
              return refused;
            if (event.captureId && event.captureId !== fact.payment.paymentId && !event.captureIds?.includes(fact.payment.paymentId))
              return refused;
            if (
              event.orderId &&
              (!fact.checkoutId || (await storage.get('checkout', fact.checkoutId))?.page.providerOrderId !== event.orderId)
            )
              return refused;
            decision.writes.push({
              ...event,
              version: event.version + 1,
              handled: { by: desk.by, note: decision.record.id, bookingId: decision.record.id, atMs: clock() },
            });
          }
        }
        if (!conflicting(fact) && conflicting(next)) decision.writes.push(reminder(decision.record, 'reversal_conflict', clock()));
      }
      if (!decision.writes.length || (await storage.commit(decision.writes))) return { ok: true, reversal: decision.record };
    }
    throw Error('Could not commit reversal after repeated conflicts');
  }

  async function save(f: PaymentFact, r: Reversal, at: number, claim?: { kind: string; reference: string }): Promise<Decision> {
    const writes: PaymentsRecord[] = [f, r];
    if (claim) {
      const id = `${r.account.provider}:${r.account.merchantAccount}:${claim.kind}:${claim.reference}`;
      const existing = await storage.get('reversalClaim', id);
      if (existing && existing.reversalId !== r.id) {
        await storage.commit([reminder(r, 'reversal_conflict', at, 'claimed:')]);
        return null;
      }
      if (!existing) writes.push({ type: 'reversalClaim', id, version: 1, reversalId: r.id });
    }
    if (!Number.isSafeInteger(reversedMinor(f) + f.disputedMinor + f.reservedMinor))
      throw Error('Reversal total exceeds safe integer range');
    return { record: r, writes };
  }

  async function finish(
    f: PaymentFact,
    r: Reversal,
    state: 'proven' | 'failed' | 'won' | 'lost',
    proof: ReversalProof,
    at: number
  ): Promise<Decision> {
    const loss = state === 'proven' || state === 'lost';
    r.state = state;
    r.proof = proof;
    r.decidedAtMs = at;
    r.nextCheckAtMs = loss ? at + DAY : null;
    if (state === 'proven') {
      if (proof.amountMinor > f.payment.amountMinor - f.refundedMinor) return null;
      f.refundedMinor += proof.amountMinor;
    }
    if (state === 'lost') {
      if (proof.amountMinor > f.payment.amountMinor - f.chargedBackMinor) return null;
      f.chargedBackMinor += proof.amountMinor;
    }
    const decision = await save(f, r, at, state === 'proven' ? { kind: 'refund', reference: proof.reference } : undefined);
    if (decision && loss) {
      f.reversalVersion++;
      await applyReversal(storage, f, r, decision.writes, at, policy);
    }
    return decision;
  }

  function requestRefund(input: RefundRequest) {
    const { paymentKey, requestId, amountMinor, currency, reason, by } = input;
    return update({ paymentKey, suffix: 'refund:' + requestId }, async (f, old, id, at) => {
      if (manual(f.account) || !text(requestId) || !text(reason) || !text(by)) return null;
      if (old) return matches(old, { amountMinor, currency }) ? replay(old) : null;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== f.payment.currency || amountMinor > refundableBalance(f))
        return null;
      f.reservedMinor += amountMinor;
      return save(f, start(f, id, 'refund', { amountMinor, currency, reason, by }, at), at);
    });
  }

  function claimRefund(id: string, by: string) {
    return update({ id }, async (f, r, _, at) => {
      if (
        manual(f.account) ||
        !text(by) ||
        r?.state !== 'requested' ||
        f.disputedMinor ||
        f.reservedMinor + reversedMinor(f) > f.payment.amountMinor
      )
        return null;
      return save(f, { ...r, version: r.version + 1, state: 'sent', claimed: { by, atMs: at }, nextCheckAtMs: at + HOUR }, at);
    });
  }

  function withdrawRefund(id: string, by: string) {
    return update({ id }, async (f, r, _, at) => {
      if (!text(by) || r?.state !== 'requested') return null;
      f.reservedMinor -= r.amountMinor;
      return save(
        f,
        { ...r, version: r.version + 1, state: 'failed', withdrawn: { by, atMs: at }, decidedAtMs: at, nextCheckAtMs: null },
        at
      );
    });
  }

  function markUnknown(id: string) {
    return update({ id }, async (f, r, _, at) => {
      if (r?.state !== 'sent') return null;
      return save(f, { ...r, version: r.version + 1, state: 'unknown', nextCheckAtMs: at }, at);
    });
  }

  function recordProof(id: string, outcome: 'proven' | 'failed', input: ReversalProof) {
    const proof = attestation(input);
    return update({ id }, async (f, r, _, at) => {
      if (
        !r ||
        r.kind !== 'refund' ||
        !valid(proof, at) ||
        r.currency !== proof.currency ||
        proof.amountMinor > r.amountMinor ||
        !['proven', 'failed'].includes(outcome)
      )
        return null;
      if (r.state === outcome && sameProof(r.proof, proof)) return replay(r);
      if (r.state !== 'sent' && r.state !== 'unknown') return null;
      f.reservedMinor -= r.amountMinor;
      return finish(f, { ...r, version: r.version + 1 }, outcome, proof, at);
    });
  }

  function external(paymentKey: string, state: 'proven' | 'open' | 'won' | 'lost', input: ReversalProof) {
    const p = attestation(input);
    const refund = state === 'proven';
    const kind = refund ? 'refund' : 'chargeback';
    return update(
      { paymentKey, suffix: (refund ? 'external:' : 'chargeback:') + p.reference },
      async (f, old, id, at) => {
        if (!valid(p, at) || p.currency !== f.payment.currency) return null;
        if (old) {
          if (old.currency !== p.currency || p.amountMinor > old.amountMinor) return null;
          if (old.state === state && sameProof(state === 'open' ? old.openingProof : old.proof, p)) return replay(old);
          if (old.state !== 'open' || state === 'open') return null;
          f.disputedMinor -= old.amountMinor;
          return finish(f, { ...old, version: old.version + 1 }, state, p, at);
        }
        // First reconcile any possible matching instruction. No second path around a reservation.
        if (refund && f.reservedMinor) {
          const conflict = start(f, id, kind, { ...p, reason: 'outstanding reservation' }, at);
          await storage.commit([reminder(conflict, 'reversal_conflict', at, 'reserved:')]);
          return null;
        }
        const r = start(f, id, kind, { ...p, reason: refund ? 'external refund' : 'dispute' }, at);
        if (state !== 'open') return finish(f, r, state, p, at);
        if (p.amountMinor > f.payment.amountMinor - f.chargedBackMinor - f.disputedMinor) return null;
        r.openingProof = p;
        f.disputedMinor += p.amountMinor;
        return save(f, r, at);
      },
      { ...input }
    );
  }

  function recordCreditNote(id: string, decision: CreditNoteDecision) {
    const input: CreditNoteDecision =
      decision.decision === 'issued'
        ? { by: decision.by, decision: decision.decision, documentId: decision.documentId }
        : { by: decision.by, decision: decision.decision, reason: decision.reason };
    return update({ id }, async (f, r, _, at) => {
      if (!r || !['proven', 'lost'].includes(r.state) || !text(input.by)) return null;
      const prior = r.creditNote;
      if (prior) {
        const same =
          prior.decision === 'issued'
            ? input.decision === 'issued' && input.documentId === prior.documentId
            : input.decision === 'not_required' && input.reason === prior.reason;
        return same ? replay(r) : null;
      }
      if (input.decision === 'issued' ? !text(input.documentId) : input.decision !== 'not_required' || !text(input.reason)) return null;
      const claim = input.decision === 'issued' ? { kind: 'document', reference: input.documentId } : undefined;
      return save(f, { ...r, version: r.version + 1, creditNote: { ...input, atMs: at }, nextCheckAtMs: null }, at, claim);
    });
  }

  return {
    requestRefund,
    claimRefund,
    withdrawRefund,
    markUnknown,
    recordProof,
    recordCreditNote,
    recordExternalRefund: (paymentKey: string, p: ReversalProof) => external(paymentKey, 'proven', p),
    recordChargeback: async (paymentKey: string, state: 'open' | 'won' | 'lost', p: ReversalProof): Promise<RefundResult> => {
      if (!['open', 'won', 'lost'].includes(state)) return refused;
      return external(paymentKey, state, p);
    },
  };
}
