/**
 * Types of the SUMIT token flow (design D18): a hosted tokenize page, then one server call.
 */
import type { OperationCapabilities, ProviderPaymentStatus, RecurringStatus } from '@nehorai/payments';

export type SumitTokenCurrency = 'ILS' | 'USD' | 'EUR';

/** 100 000 000.00: SUMIT's amounts are decimals in major units, exact in a double up to here. */
export const SUMIT_MAX_AMOUNT_MINOR = 10_000_000_000;

export interface SumitMoney {
  /**
   * In the currency's minor unit (agorot, cents): a positive integer up to
   * {@link SUMIT_MAX_AMOUNT_MINOR}. It is the final amount the card is charged, VAT included.
   */
  amountMinor: number;
  currency: SumitTokenCurrency;
}

export interface SumitTokenPaymentsConfig {
  companyId: number;
  apiKey: string;
  /** Defaults to https://api.sumit.co.il */
  baseUrl?: string;
  /**
   * Per-call timeout, a whole number of milliseconds. A mutation that times out is
   * `unknown_outcome`, so prefer a long one. Defaults to 60 000.
   */
  timeoutMs?: number;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** The customer a charge is billed to, matched by our id (`Customer.SearchMode` = ExternalIdentifier). */
export interface SumitTokenCustomer {
  /** Our stable user id. SUMIT reuses the customer with this ExternalIdentifier. */
  externalIdentifier: string;
  name: string;
  email?: string;
  phone?: string;
}

/**
 * The card as the hosted tokenize page returned it, sent as swagger `Typed.PaymentMethod`
 * (`CreditCard_Token`, `CreditCard_ExpirationMonth` / `_ExpirationYear`, both "Required for
 * credit card"). UNVERIFIED: which return-URL parameters carry these values, and whether the
 * token can be used more than once (sandbox checklist).
 */
export interface SumitCardToken {
  token: string;
  expirationMonth: number;
  expirationYear: number;
  citizenId?: string;
  cvv?: string;
}

/** The line being sold. `id` is a SUMIT income item id (a positive integer); without it SUMIT uses `name`. */
export interface SumitTokenItem {
  name: string;
  id?: number;
}

export interface BeginTokenizeParams {
  /**
   * Our reference for this checkout. SUMIT returns it on the redirect (`Identifier`), which is
   * how the token is bound to our pending checkout.
   */
  identifier: string;
  /** Where SUMIT sends the buyer back (swagger: "Leave this empty to use the default RedirectURL"). */
  redirectUrl: string;
  currency?: SumitTokenCurrency;
  merchantNumber?: string;
}

/**
 * The hosted page to send the buyer to. The swagger documents no expiry for it (UNVERIFIED in the
 * sandbox checklist), so none is returned: the app treats the link as never expiring (rule N32).
 */
export interface BeginTokenizeValue {
  redirectUrl: string;
}

export interface ChargeWithTokenParams {
  /**
   * Our operation key for this charge (rules N9, N38: app-prefixed). Stamped on the document
   * line (`Items[].Description`). No payment field returns it (swagger `Typed.Payment`), so after
   * an `unknown_outcome` findPaymentByReference can prove only that nothing was charged.
   */
  reference: string;
  customer: SumitTokenCustomer;
  card: SumitCardToken;
  /** The final amount charged. Sent with `VATIncluded: true`, and checked against the response. */
  amount: SumitMoney;
  item: SumitTokenItem;
  /** The document's description. */
  description?: string;
}

export interface SubscribeWithTokenParams {
  /**
   * Our operation key for this subscription. Stamped on the standing order
   * (`ChargeRecurringItem.Description`), which findRecurringByReference matches.
   */
  reference: string;
  customer: SumitTokenCustomer;
  card: SumitCardToken;
  /** The final amount of each monthly charge, the first one included (`VATIncluded: true`). */
  amount: SumitMoney;
  item: SumitTokenItem;
}

/**
 * swagger `Typed.Payment`, normalized. Ids are strings (SUMIT ids are int64), and only positive
 * integers we hold exactly; anything else is null.
 */
export interface SumitTokenPayment {
  paymentId: string;
  customerId: string | null;
  status: ProviderPaymentStatus;
  /** null when SUMIT's amount or currency is missing or unrecognized. */
  amount: SumitMoney | null;
  authNumber: string | null;
  /** As SUMIT sent it. */
  date: string | null;
  /**
   * `Payment.PaymentMethod`: its `Type` (swagger `PaymentMethodType`: Other 0, CreditCard 1,
   * DirectDebit 2) and `CustomerID`; null when absent.
   */
  paymentMethod: { type: 'credit_card' | 'direct_debit' | 'other' | null; customerId: string | null } | null;
  /**
   * `Payment.RecurringCustomerItemIDs`: the standing orders this payment belongs to. null when
   * absent; 'unreadable' when present but not a list of positive integer ids.
   */
  recurringItemIds: string[] | 'unreadable' | null;
  /** SUMIT's free-text `Status` / `StatusDescription`, for logs only. */
  providerStatus: string | null;
  providerStatusDescription: string | null;
  /**
   * Fields SUMIT sent that could not be read (for example `Payment.CustomerID` past 2^53, or an
   * Amount that is not a whole number of cents). Each is a fact that may decide the outcome, so a
   * money call with any of them is `unknown_outcome`.
   */
  unreadable: string[];
}

export interface ChargeWithTokenValue {
  payment: SumitTokenPayment;
  /** swagger `Payments_Charge_Response`: `CustomerID`, `DocumentID`. */
  customerId: string | null;
  documentId: string | null;
}

export interface SubscribeWithTokenValue {
  recurringItemId: string;
  /** The first charge. */
  payment: SumitTokenPayment;
  /** swagger `Recurring_Charge_Response`: `CustomerID`, `DocumentID`. */
  customerId: string | null;
  documentId: string | null;
}

/** swagger `RecurringCustomerItem`, normalized. */
export interface SumitTokenRecurringItem {
  recurringItemId: string;
  status: RecurringStatus;
  /** SUMIT's status as sent, for logs. */
  providerStatus: string | null;
  /** Our reference when we created it. */
  description: string | null;
  /** The unit price (major units) and quantity as SUMIT sent them. */
  unitPrice: number | null;
  quantity: number | null;
  dateStart: string | null;
  dateNextBilling: string | null;
}

/** A SUMIT customer: its id (a positive integer, as a string) or our ExternalIdentifier. */
export type SumitCustomerRef = { id: string } | { externalIdentifier: string };

export interface FindPaymentByReferenceParams {
  /**
   * The window to list (`Date_From` / `Date_To`). It must cover the attempt with a margin: the
   * time zone SUMIT applies is UNVERIFIED.
   */
  from: Date;
  to: Date;
  /** At most this many requests (default 20). Beyond it the listing is incomplete. */
  maxPages?: number;
}

export type SumitTokenOperation = 'beginTokenize' | 'chargeWithToken' | 'subscribeWithToken';

/**
 * SUMIT takes no idempotency key on these calls. A repeat of a money call is made safe only by
 * looking up our reference first (`reference_lookup`), and SUMIT documents no bound on when a
 * payment or standing order becomes visible in its listings (rule N2): a listing that does not
 * show a lost call's result does not prove it was not applied.
 */
export const SUMIT_TOKEN_CAPABILITIES: OperationCapabilities<SumitTokenOperation> = Object.freeze({
  beginTokenize: Object.freeze({ idempotency: 'none', visibilityBoundSeconds: null, movesMoney: false }),
  chargeWithToken: Object.freeze({ idempotency: 'reference_lookup', visibilityBoundSeconds: null, movesMoney: true }),
  subscribeWithToken: Object.freeze({ idempotency: 'reference_lookup', visibilityBoundSeconds: null, movesMoney: true }),
} as const);
