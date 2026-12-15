/**
 * Synthetic SUMIT answers in the shapes the swagger (2026-12-14) and the live recordings
 * (sumit-live.ts) show. An approved payment has two shapes: payments/get
 * shows it whole, payments/list without its authorization number and document (listedForm).
 */
import { CARD_TOKEN, liveBillingApproval, liveBillingDecline } from './sumit-live.js';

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

/** A valid payment on our page of 1 ILS, whole: the recorded approval's form, under our reference. */
export function validPagePayment(changes: Payment = {}): Payment {
  return pagePayment({ ...structuredClone(liveBillingApproval), ExternalIdentifier: REFERENCE, ID: 2756990001, DocumentID: 2756990002, ...changes });
}

/** SYNTHETIC: a valid payment billed by a standing order, with no reference. None is recorded yet. */
export function standingOrderPayment(changes: Payment = {}): Payment {
  return validPagePayment({ ID: 2756990101, ExternalIdentifier: null, RecurringCustomerItemIDs: [2756990102], ...changes });
}

/** A payment as payments/list shows it (recorded 2026-12-15): a valid one without what only payments/get states. */
export const listedForm = (p: unknown): unknown => {
  const row = p as Payment;
  if (!row || typeof row !== 'object' || row.ValidPayment !== true) return p;
  return { ...row, AuthNumber: null, ...(typeof row.DocumentID === 'number' ? { DocumentID: 0 } : {}) };
};

export const listData = (payments: unknown[], hasNextPage = false) => ({ Payments: payments, HasNextPage: hasNextPage });

/** SYNTHETIC (recurring/charge is not recorded yet): an answer that created one standing order and charged nothing today (a later Date_Start). */
export const laterStartData = (itemId = 2756991001) => ({
  Payment: null,
  DocumentID: null,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: null,
  RecurringCustomerItemIDs: [itemId],
});

/** Now, as SUMIT writes a payment date: a charge made by the call under test is dated around it. */
const now = () => new Date().toISOString();

/** SYNTHETIC (recurring/charge is not recorded yet): an answer that charged today, on the pinned method. */
export const todayData = (itemId = 2756991001, payment: Payment = {}) => ({
  Payment: validPagePayment({ ID: 2756991002, Date: now(), PaymentMethod: structuredClone(liveBillingDecline.PaymentMethod), ExternalIdentifier: null, RecurringCustomerItemIDs: [itemId], DocumentID: 2756991003, ...payment }),
  DocumentID: 2756991003,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: 'https://app.sumit.co.il/d/1',
  RecurringCustomerItemIDs: [itemId],
});

/** SYNTHETIC (recurring/charge is not recorded yet): an answer whose charge today was cleanly declined. */
export const declinedTodayData = () => ({
  Payment: pagePayment({ ID: 2756991004, Date: now(), ExternalIdentifier: null }),
  DocumentID: null,
  CustomerID: Number(CUSTOMER_ID),
  DocumentDownloadURL: null,
  RecurringCustomerItemIDs: [],
});

/** SYNTHETIC: only an empty recurring/listforcustomer is recorded (liveRecurringEmpty). */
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
