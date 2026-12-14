/**
 * Answers recorded from SUMIT's test organization (2012439015, test terminal), with
 * scripts/sandbox/probe.mjs. The card token is replaced by LIVE_TOKEN (the recording proved it
 * equal to the token sent); nothing else is changed.
 */
export const LIVE_TOKEN = 'live-token-placeholder';

/**
 * payments/charge, 1 ILS, a ValidateCard token with expiry 05/2031, 2026-12-14T20:51:29Z:
 * a clean decline (issuer code 004). The customer was created and the card saved on it.
 */
export const liveDeclinedCharge = {
  Data: {
    Payment: {
      ID: 2756962625,
      CustomerID: 2756962622,
      Date: '2026-12-14T22:51:29.6271797+02:00',
      ValidPayment: false,
      Status: '004',
      StatusDescription:
        'החברה שהנפיקה לך את כרטיס האשראי לא אישרה את החיוב. ניתן ליצור איתם קשר לבדיקת הבעיה או לנסות כרטיס אחר. (קוד 004)',
      Amount: 1,
      Currency: 0,
      PaymentMethod: {
        ID: 2756962623,
        CustomerID: null,
        CreditCard_Number: null,
        CreditCard_LastDigits: '0772',
        CreditCard_ExpirationMonth: 5,
        CreditCard_ExpirationYear: 2031,
        CreditCard_CVV: null,
        CreditCard_Track2: null,
        CreditCard_CitizenID: null,
        CreditCard_CardMask: 'XXXXXXXXXXXX0772',
        CreditCard_Token: LIVE_TOKEN,
        DirectDebit_Bank: null,
        DirectDebit_Branch: null,
        DirectDebit_Account: null,
        DirectDebit_ExpirationDate: null,
        DirectDebit_MaximumAmount: null,
        Type: 1,
      },
      AuthNumber: null,
      FirstPaymentAmount: null,
      NonFirstPaymentAmount: null,
      RecurringCustomerItemIDs: null,
      ExternalIdentifier: null,
      DocumentID: 0,
    },
    DocumentID: null,
    DocumentNumber: null,
    CustomerID: 2756962622,
    DocumentDownloadURL: null,
  },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/** payments/charge with the same token and no expiry, 2026-12-14T20:51:15Z: refused before charging. */
export const liveMissingExpiry = {
  Data: null,
  Status: 1,
  UserErrorMessage: 'Missing CreditCard_ExpirationMonth/CreditCard_ExpirationYear',
  TechnicalErrorDetails: null,
};
