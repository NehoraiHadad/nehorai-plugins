/**
 * SUMIT token-flow fixtures.
 *
 * SYNTHETIC: shaped field by field from the official swagger
 * (https://api.sumit.co.il/swagger/v1/swagger.json, the June 2026 copy; schemas named per
 * fixture), NOT recorded. Every field is one that schema has.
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

/** Typed.Payment, of 49.90 ILS: the amount of `PURCHASE_AMOUNT`. */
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
};

/** What the tests buy: exactly the amount of `validPayment`, so only a broken envelope can fail it. */
export const PURCHASE_AMOUNT = { amountMinor: 4990, currency: 'ILS' as const };

/** The first payment of a standing order: `validPayment` naming the order it belongs to. */
export const validRecurringPayment = { ...validPayment, RecurringCustomerItemIDs: [500000001] };

export const declinedPayment = {
  ...validPayment,
  ID: 900000002,
  ValidPayment: false,
  Status: '033',
  StatusDescription: 'Card declined',
  AuthNumber: null,
};

/**
 * Payments_Charge_Response.Data of a clean decline. The swagger types DocumentID, DocumentNumber
 * and CustomerID as nullable int64; whether SUMIT sends null, 0 or nothing for "none" is
 * UNVERIFIED, so the decline fixture uses 0 and the tests cover null and absent too.
 */
export const declinedChargeData = () => ({
  Payment: declinedPayment,
  DocumentID: 0,
  DocumentNumber: 0,
  CustomerID: 800000001,
  DocumentDownloadURL: null,
});

/** Recurring_Charge_Response.Data of a clean decline, with the standing-order list given. */
export const declinedRecurringData = (ids: unknown) => ({
  Payment: declinedPayment,
  DocumentID: 0,
  CustomerID: 800000001,
  DocumentDownloadURL: null,
  ...(ids === 'absent' ? {} : { RecurringCustomerItemIDs: ids }),
});

/** Payments_Charge_Response.Data */
export const chargeData = (payment: unknown = validPayment) => ({
  Payment: payment,
  DocumentID: 600000001,
  DocumentNumber: 40001,
  CustomerID: 800000001,
  DocumentDownloadURL: 'https://app.sumit.co.il/SYNTHETIC',
});

/**
 * Recurring_Charge_Response.Data. Both arguments are required: `ids` is what the response says,
 * and `'absent'` leaves the field out entirely.
 */
export const recurringChargeData = (payment: unknown, ids: unknown) => ({
  Payment: payment,
  DocumentID: 600000001,
  CustomerID: 800000001,
  DocumentDownloadURL: 'https://app.sumit.co.il/SYNTHETIC',
  ...(ids === 'absent' ? {} : { RecurringCustomerItemIDs: ids }),
});

/** Payments_List_Response.Data */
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

/** Recurring_ListForCustomer_Response.Data */
export const recurringListData = (RecurringItems: unknown[]) => ({ RecurringItems });
