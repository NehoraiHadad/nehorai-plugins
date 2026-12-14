/**
 * SUMIT statuses as core statuses. Every documented value is mapped explicitly; anything else,
 * a numeric string included, is `unknown`.
 */
import type { ProviderPaymentStatus, RecurringStatus } from '@nehorai/payments';

/**
 * swagger `RecurringCustomerItemStatus`: Active 0, Cancelled 1, DisabledFailedBillingPayment 3,
 * FinishedExpired 9, GracePeriod 11, PendingForFirstPayment 12, CancelledByCustomer 13,
 * PendingRetry 14. .NET serializes it as the number or the name.
 *
 * 3 is `blocked`, not terminal: SUMIT resumes billing when the card is updated (rule N30,
 * https://help.sumit.co.il/he/articles/16442682).
 */
const RECURRING_BY_NUMBER = new Map<number, RecurringStatus>([
  [0, 'active'],
  [1, 'canceled'],
  [3, 'blocked'],
  [9, 'ended'],
  [11, 'in_dunning'],
  [12, 'pending_first_payment'],
  [13, 'canceled'],
  [14, 'in_dunning'],
]);
const RECURRING_BY_NAME = new Map<string, RecurringStatus>([
  ['Active', 'active'],
  ['Cancelled', 'canceled'],
  ['DisabledFailedBillingPayment', 'blocked'],
  ['FinishedExpired', 'ended'],
  ['GracePeriod', 'in_dunning'],
  ['PendingForFirstPayment', 'pending_first_payment'],
  ['CancelledByCustomer', 'canceled'],
  ['PendingRetry', 'in_dunning'],
]);

export function mapRecurringStatus(value: unknown): RecurringStatus {
  if (typeof value === 'number') return RECURRING_BY_NUMBER.get(value) ?? 'unknown';
  if (typeof value === 'string') return RECURRING_BY_NAME.get(value) ?? 'unknown';
  return 'unknown';
}

/**
 * swagger `Typed.Payment`: `ValidPayment` (bool) is the outcome. `Status` / `StatusDescription`
 * are free text with no documented enum, so they are kept for logs and never interpreted.
 */
export function mapPaymentStatus(validPayment: unknown): ProviderPaymentStatus {
  if (validPayment === true) return 'succeeded';
  if (validPayment === false) return 'failed';
  return 'unknown';
}
