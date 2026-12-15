/**
 * Synthetic SUMIT answers in the shapes the swagger (2026-12-14) and the live recordings
 * (sumit-live.ts) show. A valid payment on the page is not recorded yet (no test card has been
 * approved), so its shape is the recorded decline with ValidPayment true and an approval.
 */
import { CARD_TOKEN, liveBillingDecline } from './sumit-live.js';

export const REFERENCE = 'sc:checkout-1';
export const CUSTOMER_ID = '2756972686';
export const METHOD_ID = '2756977052';
/** 1 ILS, the amount every live probe used. */
export const AMOUNT = { amountMinor: 100, currency: 'ILS' as const };

export const envelope = (data: unknown) => ({ Status: 0, UserErrorMessage: null, TechnicalErrorDetails: null, Data: data });
export const businessError = (message = 'Business error') => ({ Status: 1, UserErrorMessage: message, TechnicalErrorDetails: null, Data: null });
export const technicalError = () => ({ Status: 2, UserErrorMessage: 'Technical error', TechnicalErrorDetails: 'details', Data: null });

type Payment = Record<string, unknown>;

/** A payment on our page: the recorded decline, with our reference and the given changes. */
export function pagePayment(changes: Payment = {}): Payment {
  return { ...structuredClone(liveBillingDecline), ExternalIdentifier: REFERENCE, ...changes };
}

/** A valid payment on our page of 1 ILS. */
/**
 * SYNTHETIC: no approved payment is recorded yet (docs/sandbox-checklist.md section 1). It has the
 * approval form the adapter accepts: Status "000", an authorization number, no description.
 */
export function validPagePayment(changes: Payment = {}): Payment {
  return pagePayment({ ID: 2756990001, ValidPayment: true, Status: '000', StatusDescription: null, AuthNumber: '0123456', DocumentID: 2756990002, ...changes });
}

/** A valid payment billed by a standing order: no reference. */
export function standingOrderPayment(changes: Payment = {}): Payment {
  return validPagePayment({ ID: 2756990101, ExternalIdentifier: null, RecurringCustomerItemIDs: [2756990102], ...changes });
}

export const listData = (payments: unknown[], hasNextPage = false) => ({ Payments: payments, HasNextPage: hasNextPage });

/** A recurring/charge answer that created one standing order and charged nothing today (a later Date_Start). */
export const laterStartData = (itemId = 2756991001) => ({
  Payment: null,
  DocumentID: null,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: null,
  RecurringCustomerItemIDs: [itemId],
});

/** Now, as SUMIT writes a payment date: a charge made by the call under test is dated around it. */
const now = () => new Date().toISOString();

/** A recurring/charge answer that charged today, on the pinned method. */
export const todayData = (itemId = 2756991001, payment: Payment = {}) => ({
  Payment: validPagePayment({ ID: 2756991002, Date: now(), ExternalIdentifier: null, RecurringCustomerItemIDs: [itemId], DocumentID: 2756991003, ...payment }),
  DocumentID: 2756991003,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: 'https://app.sumit.co.il/d/1',
  RecurringCustomerItemIDs: [itemId],
});

/** A recurring/charge answer whose charge today was cleanly declined. */
export const declinedTodayData = () => ({
  Payment: pagePayment({ ID: 2756991004, Date: now(), ExternalIdentifier: null }),
  DocumentID: null,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: null,
  RecurringCustomerItemIDs: [],
});

export const recurringItem = (id: number, description: string | null, status = 0) => ({
  ID: id,
  Item: { ID: 5, Name: 'Monthly plan', Description: null, Price: 1, Currency: 0, Properties: { x: 1 } },
  Quantity: 1,
  UnitPrice: 1,
  Date_Start: '2027-01-14T00:00:00',
  Date_Last: null,
  Date_NextBilling: '2027-01-14T00:00:00',
  Date_PreviousBilling: null,
  Status: status,
  Description: description,
});

export const recurringListData = (items: unknown[]) => ({ RecurringItems: items });

export { CARD_TOKEN };
