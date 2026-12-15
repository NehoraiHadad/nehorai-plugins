import { completesRow, factProblem, judgedStatus, paymentContradiction } from './payment.js';
import type { SumitBillingPayment } from './types.js';

type RenewalOutcome =
  | { status: 'succeeded' | 'declined'; payment: SumitBillingPayment }
  | { status: 'unclear'; reason: string; payment: SumitBillingPayment };

/**
 * Judge one listed charge against payments/get. The caller decides which standing order,
 * if any, to credit. An empty list of ids on get tells us nothing about that choice.
 */
export function renewalOutcome(row: SumitBillingPayment, whole: SumitBillingPayment): RenewalOutcome {
  const payment = { ...whole, recurringItemIds: row.recurringItemIds };
  const unclear = (reason: string): RenewalOutcome => ({ status: 'unclear', reason, payment });
  const problem = factProblem(row) ?? factProblem(whole);
  if (problem) return unclear(problem);

  if (!completesRow(row, payment)) return unclear('payments/get disagrees with the listed payment');
  if (whole.recurringItemIds.length) {
    const listed = new Set(row.recurringItemIds);
    const stated = new Set(whole.recurringItemIds);
    if (listed.size !== stated.size || whole.recurringItemIds.some((id) => !listed.has(id))) {
      return unclear('payments/get names different standing orders');
    }
  }

  const contradiction = paymentContradiction(whole);
  if (contradiction) return unclear(contradiction);
  switch (judgedStatus(whole)) {
    case 'succeeded': return { status: 'succeeded', payment };
    case 'failed': return { status: 'declined', payment };
    default: return unclear('payments/get status disagrees with its fields');
  }
}
