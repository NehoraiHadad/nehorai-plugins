/**
 * Answers recorded from SUMIT's test organization (2012439015, test terminal), 2026-12-14 to 16, with
 * scripts/sandbox/probe.mjs. Card tokens are replaced by CARD_TOKEN, and the key in a
 * document's download link by x; nothing else is changed.
 */
export const CARD_TOKEN = 'card-token-placeholder';

/** The reference of the billing page that received the declined attempt (and two that hung). */
export const DECLINED_PAGE_REFERENCE = 'probe-b-1797283200614';
/** The reference of the billing page left unpaid until it expired (ExpirationHours 1). */
export const EXPIRED_PAGE_REFERENCE = 'probe-b-1797281963918';

/** /billing/payments/beginredirect/, 1 ILS, ExpirationHours 240, 21:20:01Z. */
export const liveBeginRedirect = {
  Data: { RedirectURL: 'https://pay.sumit.co.il/xa5jvr/a/redirectpayment/?redirectid=1ae681a3-d14c-41bd-8d50-c22503152e88' },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

const method = (id: number, last4: string, citizenId: string | null) => ({
  ID: id,
  CustomerID: null,
  CreditCard_Number: null,
  CreditCard_LastDigits: last4,
  CreditCard_ExpirationMonth: 5,
  CreditCard_ExpirationYear: 2031,
  CreditCard_CVV: null,
  CreditCard_Track2: null,
  CreditCard_CitizenID: citizenId,
  CreditCard_CardMask: `XXXXXXXXXXXX${last4}`,
  CreditCard_Token: CARD_TOKEN,
  DirectDebit_Bank: null,
  DirectDebit_Branch: null,
  DirectDebit_Account: null,
  DirectDebit_ExpirationDate: null,
  DirectDebit_MaximumAmount: null,
  Type: 1,
});

/** A token charge declined by the issuer (code 004): no reference, as payments/charge sets none. */
export const liveTokenDecline = {
  ID: 2756962625,
  CustomerID: 2756962622,
  Date: '2026-12-14T22:51:30+02:00',
  ValidPayment: false,
  Status: '004',
  StatusDescription: ' (קוד 004)',
  Amount: 1,
  Currency: 0,
  PaymentMethod: method(2756962623, '0772', null),
  AuthNumber: null,
  FirstPaymentAmount: null,
  NonFirstPaymentAmount: null,
  RecurringCustomerItemIDs: null,
  ExternalIdentifier: null,
  DocumentID: 0,
};

/** An attempt on the billing page declined by the issuer (code 003): it carries our reference. */
export const liveBillingDecline = {
  ID: 2756977053,
  CustomerID: 2756972686,
  Date: '2026-12-14T23:28:24+02:00',
  ValidPayment: false,
  Status: '003',
  StatusDescription: ' (קוד 003)',
  Amount: 1,
  Currency: 0,
  PaymentMethod: method(2756977052, '4982', '12345678'),
  AuthNumber: null,
  FirstPaymentAmount: null,
  NonFirstPaymentAmount: null,
  RecurringCustomerItemIDs: null,
  ExternalIdentifier: DECLINED_PAGE_REFERENCE,
  DocumentID: 0,
};

/** An approved payment on the same page, as /billing/payments/get/ shows it (2026-12-15, 06:58Z). */
export const liveBillingApproval = {
  ID: 2757603165,
  CustomerID: 2756972686,
  Date: '2026-12-15T08:56:59+02:00',
  ValidPayment: true,
  Status: '000',
  StatusDescription: ' (קוד 000)',
  Amount: 1,
  Currency: 0,
  PaymentMethod: method(2757603145, '9154', '12345678'),
  AuthNumber: '0494114',
  FirstPaymentAmount: null,
  NonFirstPaymentAmount: null,
  RecurringCustomerItemIDs: null,
  ExternalIdentifier: DECLINED_PAGE_REFERENCE,
  DocumentID: 2757603222,
};

/**
 * The same payment as /billing/payments/list/ shows it: no authorization number, no document. The
 * same at 2 and at 13 minutes after the payment.
 */
export const liveBillingApprovalListed = { ...liveBillingApproval, AuthNumber: null, DocumentID: 0 };

/** /billing/payments/list/ for that page after the approval (2026-12-15, 06:58:48Z). */
export const livePaidPaymentsList = {
  Data: { Payments: [liveBillingDecline, liveBillingApprovalListed], HasNextPage: false },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/** /billing/recurring/listforcustomer/ for that customer, by ID and by our ExternalIdentifier alike (2026-12-15). */
export const liveRecurringEmpty = { Data: { RecurringItems: [] }, Status: 0, UserErrorMessage: null, TechnicalErrorDetails: null };

/** The reference of the standing order that starts the next day, and of the one charged at once. */
export const LATER_ORDER_REFERENCE = 'probe-r-1797320434387';
export const TODAY_ORDER_REFERENCE = 'probe-r-1797320454380';

/** /billing/recurring/charge/ with `Date_Start` the next day (2026-12-15, 07:40:34Z): nothing charged. */
export const liveRecurringLater = {
  Data: { Payment: null, DocumentID: null, CustomerID: 2756972686, DocumentDownloadURL: null, RecurringCustomerItemIDs: [2758875622] },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/**
 * The payment of a standing order charged at once, as /billing/recurring/charge/ answers it (sent
 * 07:40:54.38Z). Its description has a word the reads do not, and its document is stated only
 * beside it.
 */
export const liveRecurringPayment = {
  ID: 2758875795,
  CustomerID: 2756972686,
  Date: '2026-12-15T09:40:54.7680251+02:00',
  ValidPayment: true,
  Status: '000',
  StatusDescription: 'מאושר (קוד 000)',
  Amount: 1,
  Currency: 0,
  PaymentMethod: method(2757603145, '9154', '12345678'),
  AuthNumber: '0494273',
  FirstPaymentAmount: null,
  NonFirstPaymentAmount: null,
  RecurringCustomerItemIDs: [2758875796],
  ExternalIdentifier: null,
  DocumentID: 0,
};

/** /billing/recurring/charge/ without `Date_Start`, on the pinned method. */
export const liveRecurringToday = {
  Data: {
    Payment: liveRecurringPayment,
    DocumentID: 2758875803,
    CustomerID: 2756972686,
    DocumentDownloadURL: 'https://pay.sumit.co.il/xa5jvr/a/history/x/?download=2758875803&downloadkey=x&original=true',
    RecurringCustomerItemIDs: [2758875796],
  },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/** That payment in /billing/payments/get/: its document and authorization, but not its standing order. */
export const liveRecurringPaymentWhole = {
  ...liveRecurringPayment,
  Date: '2026-12-15T09:40:55+02:00',
  StatusDescription: ' (קוד 000)',
  RecurringCustomerItemIDs: null,
  DocumentID: 2758875803,
};

/** That payment in /billing/payments/list/: its standing order, but not its document or authorization. */
export const liveRecurringPaymentListed = {
  ...liveRecurringPaymentWhole,
  AuthNumber: null,
  RecurringCustomerItemIDs: [2758875796],
  DocumentID: 0,
};

const orderItem = { Duration_Days: 0, Duration_Months: 0, ID: 2758875621, Name: 'Sandbox probe B recurring', Description: null, Price: null, Currency: null, Cost: null, ExternalIdentifier: null, SKU: null, SearchMode: null, Properties: null };

/** The two items in /billing/recurring/listforcustomer/: charged at once, and waiting for its first day. */
export const liveTodayOrder = {
  ID: 2758875796,
  Item: orderItem,
  Quantity: 1,
  UnitPrice: 1,
  Date_Start: '2026-12-15T00:00:00+02:00',
  Date_Last: null as string | null,
  Date_NextBilling: '2027-01-15T00:00:00+02:00',
  Date_PreviousBilling: '2026-12-15T00:00:00+02:00' as string | null,
  Status: 0,
  Description: TODAY_ORDER_REFERENCE,
};
export const liveLaterOrder = {
  ...liveTodayOrder,
  ID: 2758875622,
  Date_Start: '2026-12-16T00:00:00+02:00',
  Date_NextBilling: '2026-12-16T00:00:00+02:00',
  Date_PreviousBilling: null,
  Status: 12,
  Description: LATER_ORDER_REFERENCE,
};
/** The first one after /billing/recurring/cancel/ (which answers `Data: {}`): only its Status changed. */
export const liveCanceledOrder = { ...liveTodayOrder, Status: 1 };

const ordersListed = (items: unknown[]) => ({ Data: { RecurringItems: items }, Status: 0, UserErrorMessage: null, TechnicalErrorDetails: null });
/** That listing after the charge, and after the cancel. */
export const liveOrdersListed = ordersListed([liveTodayOrder, liveLaterOrder]);
export const liveOrdersAfterCancel = ordersListed([liveCanceledOrder, liveLaterOrder]);

/** The query SUMIT returned the payer with, on RedirectURL. */
export const liveCheckoutReturn =
  'OG-CustomerID=2756972686&OG-PaymentID=2757603165&OG-PaymentType=CreditCard&OG-ExternalIdentifier=probe-b-1797283200614&OG-DocumentNumber=10008';

/**
 * /billing/payments/list/ for 2026-12-14..16, read at 21:57Z and every minute to 22:07Z: the same
 * two payments each time. Two later submissions on the declined page hung on SUMIT's spinner and
 * then hit its rate limit ("Too many attempts detected"); the page left unpaid expired at about
 * 21:59:30Z. None of them added a payment.
 */
export const livePaymentsList = {
  Data: { Payments: [liveTokenDecline, liveBillingDecline], HasNextPage: false },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/** /billing/payments/get/ for the token decline. */
export const livePaymentsGet = {
  Data: { Payment: liveTokenDecline },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

/**
 * The first scheduled charge of the standing order that starts the next day, declined (code 003), as
 * /billing/payments/list/ shows it (2026-12-16, 05:59:17Z). It ran on method 2756977052 (****4982),
 * the customer's active card, not on the one the order was created with (2757603145, ****9154).
 * payments/get shows the same payment with `RecurringCustomerItemIDs` null.
 */
export const liveRenewalDeclineListed = {
  ...liveBillingDecline,
  ID: 2767632180,
  Date: '2026-12-16T07:05:03+02:00',
  PaymentMethod: method(2756977052, '4982', null),
  RecurringCustomerItemIDs: [2758875622],
  ExternalIdentifier: null,
};
