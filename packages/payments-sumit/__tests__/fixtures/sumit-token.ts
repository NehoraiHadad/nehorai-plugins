/**
 * SUMIT token-flow fixtures.
 *
 * SYNTHETIC: shaped field by field from the official swagger
 * (https://api.sumit.co.il/swagger/v1/swagger.json, schemas named per fixture), NOT recorded.
 * No live SUMIT call was made. Replace each one with a recording from the test organization
 * when the sandbox checklist (docs/sandbox-checklist.md) is run; keep the export names.
 */

/** Teva.Common.ResponseStatus: Success 0, BusinessError 1, TechnicalError 2. */
export const envelope = (Data: unknown, Status: number | string = 0) => ({
  Status,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
  Data,
});

export const businessError = (message = 'Card declined') => ({
  Status: 1,
  UserErrorMessage: message,
  TechnicalErrorDetails: null,
  Data: null,
});

export const technicalError = (details = 'Gateway timeout') => ({
  Status: 2,
  UserErrorMessage: null,
  TechnicalErrorDetails: details,
  Data: null,
});

/** CreditGuy_Gateway_BeginRedirect_Response.Data */
export const beginRedirectData = {
  RedirectURL: 'https://pay.sumit.co.il/creditguy/gateway/redirect/?id=SYNTHETIC',
};

/** Typed.Payment */
export const validPayment = {
  ID: 900000001,
  CustomerID: 800000001,
  Date: '2026-12-14T10:00:00+02:00',
  ValidPayment: true,
  Status: '000',
  StatusDescription: 'Approved',
  Amount: 49.9,
  Currency: 0,
  PaymentMethod: { ID: 700000001, CustomerID: 800000001, CreditCard_LastDigits: '4242', Type: 1 },
  AuthNumber: '0123456',
  FirstPaymentAmount: null,
  NonFirstPaymentAmount: null,
  RecurringCustomerItemIDs: null,
  ExternalIdentifier: null,
  DocumentID: 600000001,
};

export const declinedPayment = {
  ...validPayment,
  ID: 900000002,
  ValidPayment: false,
  Status: '033',
  StatusDescription: 'Card declined',
  AuthNumber: null,
  DocumentID: null,
};

/** Billing_Payments_Charge_Response.Data */
export const chargeData = (payment: unknown = validPayment) => ({
  Payment: payment,
  DocumentID: 600000001,
  DocumentNumber: 40001,
  CustomerID: 800000001,
  DocumentDownloadURL: 'https://app.sumit.co.il/SYNTHETIC',
});

/** Billing_Recurring_Charge_Response.Data */
export const recurringChargeData = (payment: unknown = validPayment, ids: unknown = [500000001]) => ({
  Payment: payment,
  DocumentID: 600000001,
  CustomerID: 800000001,
  DocumentDownloadURL: 'https://app.sumit.co.il/SYNTHETIC',
  RecurringCustomerItemIDs: ids,
});

/** Billing_Payments_List_Response.Data */
export const paymentsListData = (Payments: unknown[], HasNextPage: unknown = false) => ({ Payments, HasNextPage });

/** RecurringCustomerItem */
export const recurringItem = (over: Record<string, unknown> = {}) => ({
  ID: 500000001,
  Item: { ID: 400000001, Name: 'Monthly plan' },
  Quantity: 1,
  UnitPrice: 49.9,
  Date_Start: '2026-12-14',
  Date_Last: null,
  Date_NextBilling: '2027-01-14',
  Date_PreviousBilling: '2026-12-14',
  Status: 0,
  Description: 'sc:sub:op-1',
  ...over,
});

/** Billing_Recurring_ListForCustomer_Response.Data */
export const recurringListData = (RecurringItems: unknown[]) => ({ RecurringItems });
