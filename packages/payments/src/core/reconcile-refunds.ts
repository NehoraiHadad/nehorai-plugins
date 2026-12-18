import type { CheckoutObservation } from './decide.js';
import { paymentKey, type Checkout } from './records.js';
import type { RefundResult, ReversalProof } from './reversals.js';
import type { PaymentsStorage } from './storage.js';

type Item = { key: string; proof: ReversalProof };

export async function reconcileRefunds(
  storage: PaymentsStorage, checkout: Checkout, observation: CheckoutObservation,
  record: (key: string, proof: ReversalProof) => Promise<RefundResult>
) {
  if (observation.status !== 'read') return false;
  const linked: Item[] = [];
  const external: Item[] = [];
  const failures: Error[] = [];
  const prefix = paymentKey(checkout.account, 'refund:');
  for (const { payment, refunds } of observation.payments) {
    if (!refunds?.length) continue;
    const prior = checkout.payments.find(seen => seen.payment.paymentId === payment.paymentId);
    if (prior?.decision !== 'held' && prior?.decision !== 'fulfilled') continue;
    const key = paymentKey(checkout.account, payment.paymentId);
    for (const proof of refunds) {
      try {
        const claim = await storage.get('reversalClaim', prefix + proof.reference);
        (claim ? linked : external).push({ key, proof });
      } catch (cause) {
        failures.push(new Error(proof.reference, { cause }));
      }
    }
  }
  for (const { key, proof } of [...linked, ...external]) {
    try {
      const result = await record(key, proof);
      if (!result.ok) failures.push(new Error(proof.reference + ' ' + result.reason));
    } catch (cause) {
      failures.push(new Error(proof.reference, { cause }));
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Could not reconcile refunds ' + failures.map(e => e.message).join(', '));
  return linked.length + external.length > 0;
}
