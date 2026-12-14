/**
 * SUMIT statuses as core statuses. Every value is mapped explicitly; anything else is `unknown`.
 */
import type { ProviderPaymentStatus, RecurringStatus } from '@nehorai/payments';

/**
 * swagger `RecurringCustomerItemStatus`: Active 0, Cancelled 1, DisabledFailedBillingPayment 3,
 * FinishedExpired 9, GracePeriod 11, PendingForFirstPayment 12, CancelledByCustomer 13,
 * PendingRetry 14. Serialized as the number or the name.
 *
 * 3 is `blocked`, not terminal: SUMIT resumes billing when the card is updated (rule N30,
 * https://help.sumit.co.il/he/articles/16442682).
 */
const RECURRING: Record<string, RecurringStatus> = {
  '0': 'active',
  Active: 'active',
  '1': 'canceled',
  Cancelled: 'canceled',
  '3': 'blocked',
  DisabledFailedBillingPayment: 'blocked',
  '9': 'ended',
  FinishedExpired: 'ended',
  '11': 'in_dunning',
  GracePeriod: 'in_dunning',
  '12': 'pending_first_payment',
  PendingForFirstPayment: 'pending_first_payment',
  '13': 'canceled',
  CancelledByCustomer: 'canceled',
  '14': 'in_dunning',
  PendingRetry: 'in_dunning',
};

export function mapRecurringStatus(value: unknown): RecurringStatus {
  if (typeof value !== 'number' && typeof value !== 'string') return 'unknown';
  return Object.prototype.hasOwnProperty.call(RECURRING, String(value)) ? RECURRING[String(value)] : 'unknown';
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
