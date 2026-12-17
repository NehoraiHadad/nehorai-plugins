/** POST /accounting/customers/getdetailsurl/, 2026-12-17, both HTTP 200. URL ids replaced. */
export const customerPage = {
  Data: { CustomerHistoryURL: 'https://pay.sumit.co.il/123/a/history/456/' },
  Status: 0,
  UserErrorMessage: null,
  TechnicalErrorDetails: null,
};

export const unknownCustomer = {
  Data: null,
  Status: 1,
  UserErrorMessage: 'Customer not found',
  TechnicalErrorDetails: null,
};
