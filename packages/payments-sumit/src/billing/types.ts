/**
 * Types of the SUMIT billing flow (design D18 option B, docs/billing-flow-design.md): the buyer
 * pays on SUMIT's hosted billing page; our server confirms by reading the payment, and bills a
 * subscription on the card that payment saved.
 */
import type { OperationCapabilities, ProviderPaymentStatus, RecurringStatus } from '@nehorai/payments';

export type SumitCurrency = 'ILS' | 'USD' | 'EUR';

/** 100 000 000.00 in minor units: the largest amount this adapter sends (not a cap on what it reads). */
export const SUMIT_MAX_AMOUNT_MINOR = 10_000_000_000;

/**
 * An amount SUMIT reports: the currency is any `Accounting_Typed_DocumentCurrency` the swagger
 * lists, as its ISO code, so a payment in a currency this adapter does not sell is still read (and
 * judged a wrong amount), never mistaken for an unreadable row.
 */
export interface SumitReportedMoney {
  /**
   * Hundredths of the major unit, whatever the currency (SUMIT reports a decimal `Amount`): equal
   * to minor units for ILS, USD and EUR. A payment whose amount is not a whole number of
   * hundredths cannot be read.
   */
  amountMinor: number;
  currency: string;
}

export interface SumitMoney {
  /** In the currency's minor unit (agorot, cents): a positive integer up to {@link SUMIT_MAX_AMOUNT_MINOR}. */
  amountMinor: number;
  currency: SumitCurrency;
}

/** The default `timeoutMs`. The core's `requestTimeoutMs` must be at least the timeout in use. */
export const SUMIT_REQUEST_TIMEOUT_MS = 60_000;

export interface SumitBillingConfig {
  companyId: number;
  apiKey: string;
  /** Defaults to https://api.sumit.co.il */
  baseUrl?: string;
  /**
   * Per-call timeout, a whole number of milliseconds. A mutation that times out is
   * `unknown_outcome`, so prefer a long one. Defaults to `SUMIT_REQUEST_TIMEOUT_MS`.
   */
  timeoutMs?: number;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** The buyer, as a SUMIT customer matched by our user id (`Customer.SearchMode` ExternalIdentifier). One per user. */
export interface SumitBillingCustomer {
  /** Our stable user id. SUMIT reuses the customer with this ExternalIdentifier. */
  externalIdentifier: string;
  name: string;
  email?: string;
  phone?: string;
}

/** A line sold on the page. `id` is a SUMIT income item id; without it SUMIT uses `name`. */
export interface SumitCheckoutItem {
  name: string;
  id?: number;
  /** The final price of one unit, VAT included, in the checkout's currency's minor unit. */
  unitAmountMinor: number;
  /** A positive whole number. Defaults to 1. */
  quantity?: number;
}

export interface BeginCheckoutParams {
  /**
   * Our checkout reference: an operation key no other checkout uses. SUMIT puts it on every
   * payment made on the page (`Payment.ExternalIdentifier`, seen on the test organization) and
   * returns it as `OG-ExternalIdentifier`.
   */
  reference: string;
  customer: SumitBillingCustomer;
  items: SumitCheckoutItem[];
  currency: SumitCurrency;
  /** Receives `OG-CustomerID`, `OG-PaymentID` and `OG-ExternalIdentifier` after a payment. */
  redirectUrl: string;
  /** Receives `OG-ExternalIdentifier` when the buyer cancels. */
  cancelUrl?: string;
  /** How long the page stays payable: 1 to 240 hours (swagger). */
  expirationHours: number;
  /**
   * Whether the card is saved on the customer: true for a subscription's first payment (its
   * standing order is billed on that card), false for a one-time purchase
   * (`PreventSavingPaymentMethod: true`).
   */
  saveCard: boolean;
  /** Printed on the document. */
  documentDescription?: string;
}

export interface BeginCheckoutValue {
  /** The page to send the buyer to. */
  redirectUrl: string;
  /** The total the page asks for: the sum of the lines. */
  amount: SumitMoney;
  /**
   * The page cannot be paid after this time: the answer's arrival plus `expirationHours` (SUMIT
   * created the page before it answered). A reconcile sweep keeps looking until then, plus a
   * margin; a payment can still become visible later (no visibility bound is documented).
   */
  expiresBy: Date;
}

/** What the return URL says. Unsigned: a hint for which payment to read, never proof of one. */
export interface SumitCheckoutReturn {
  paymentId: string | null;
  customerId: string | null;
  reference: string | null;
}

/** swagger `Typed.PaymentMethod` of a payment, as far as this flow uses it. */
export interface SumitBillingPaymentMethod {
  /** The saved method's id: the card a standing order is created with, not a binding one (see `paymentMethodId`). */
  id: string | null;
  type: 'credit_card' | 'direct_debit' | 'other' | null;
  lastDigits: string | null;
  expirationMonth: number | null;
  expirationYear: number | null;
}

/**
 * swagger `Typed.Payment`, read whole: a payment any of whose fields cannot be read, or that has a
 * field the schema does not, is not a `SumitBillingPayment` (a read of it fails, a listing counts it as
 * unreadable). Ids are strings of the int64 SUMIT sent.
 */
export interface SumitBillingPayment {
  paymentId: string;
  customerId: string | null;
  /** SUMIT's `ValidPayment`, as written. */
  validPayment: boolean;
  /**
   * What the payment proves, decided in one place (paymentContradiction): `succeeded` only for a
   * valid payment in the approval form, `failed` only for a clean decline, `unknown` for a
   * payment that says two things. Never grant on anything but `succeeded`.
   */
  status: ProviderPaymentStatus;
  amount: SumitReportedMoney;
  /** `Payment.ExternalIdentifier`: the checkout reference, for a payment made on our page. */
  reference: string | null;
  documentId: string | null;
  authNumber: string | null;
  /** As SUMIT wrote it. */
  date: string | null;
  paymentMethod: SumitBillingPaymentMethod | null;
  /**
   * The standing orders this payment belongs to. payments/list and the answer to recurring/charge
   * state them; payments/get does not (recorded 2026-12-15), so empty on a payment read by
   * getPayment proves nothing.
   */
  recurringItemIds: string[];
  /** SUMIT's free-text `Status` / `StatusDescription` (an issuer code such as "003"), for logs only. */
  providerStatus: string | null;
  providerStatusDescription: string | null;
}

interface PaymentListing {
  /** When reading the listing began. */
  listedFrom: Date;
  /** The window listed (`Date_From`, `Date_To`): a payment dated outside it contradicts the listing. */
  window: { from: Date; to: Date };
  /**
   * Every page was read, ending in `HasNextPage: false`, with no page over 1000 rows and no payment
   * listed twice. Says nothing of whether each row could be read.
   */
  complete: boolean;
}

/** Every readable payments/list row on the account, before any payments/get calls. */
export interface AccountPayments extends PaymentListing {
  /** Unreadable rows with enough information to track a possible renewal. */
  partial?: import('@nehorai/payments/core').RenewalRow[];
  payments: SumitBillingPayment[];
  /** Rows that could not be read. */
  unreadable: number;
  /** Unreadable rows whose payment id could still be read. */
  unreadableIds: string[];
}

/** A payments/list row that could not be read whole, by what it still says on its own. */
export interface UnreadRow {
  /** Null when it could not be read: the row may then be a version of any payment. */
  paymentId: string | null;
  /**
   * Whether it may be money paid on this checkout's page:
   * - `maybe`: it carries our reference;
   * - `by_total`: only if its amount is the checkout's total;
   * - `no`: it says it is not (another reference, a standing order, a decline).
   * Whichever it is, it may be another version of the payment its id names.
   */
  ours: 'maybe' | 'by_total' | 'no';
  /** As sent, a negative amount included. Null when it could not be read; so is `currency`. */
  amountMinor: number | null;
  currency: string | null;
}

/** The payments a checkout's window shows, by reference. */
export interface CheckoutPayments extends PaymentListing {
  /**
   * On an incomplete listing: whether a page is missing. False when every page was read and the
   * rows contradict each other, which no later page can settle.
   */
  truncated?: boolean;
  /**
   * The rows that could not be read whole. A valid attempt of ours that payments/get could not
   * confirm is here too, as a second version of itself.
   */
  unread: UnreadRow[];
  /**
   * Every payment carrying our reference, valid or not: every attempt on the page. A valid one is
   * completed by payments/get (a listing leaves out its authorization number and document); one
   * that could not be read there, or read differently, proves nothing and keeps the outcome open.
   */
  attempts: SumitBillingPayment[];
  /**
   * Payments without our reference that may have moved money and say nothing of where they belong:
   * not a clean decline, no other reference, no standing order. Our page always sends our
   * reference and charges one total, so one of exactly that total keeps the outcome open
   * (a candidate for a person), and one of another amount is not ours.
   */
  unattributed: SumitBillingPayment[];
}

/**
 * What a checkout's payments say, judged against the total the page asked for
 * (`checkoutOutcome`). Whether to grant, hold or refund is the app's decision.
 */
export type CheckoutOutcome =
  /** Exactly one valid attempt, of exactly the amount, and nothing else that may be ours. */
  | { status: 'paid'; payment: SumitBillingPayment }
  /** Two or more valid attempts on one checkout: a double charge. */
  | { status: 'paid_more_than_once'; payments: SumitBillingPayment[] }
  /** A valid attempt of another amount or currency. */
  | { status: 'paid_wrong_amount'; payments: SumitBillingPayment[] }
  /**
   * No valid payment that may be ours, in a complete listing read at `listedFrom`. Not final:
   * SUMIT documents no visibility bound, so a payment can still appear (a late payment).
   */
  | { status: 'not_paid'; listedFrom: Date; declined: SumitBillingPayment[] }
  /** The listing cannot say: incomplete, or a row of the checkout's total that may be ours. */
  | { status: 'unknown'; reason: string; candidates: SumitBillingPayment[] };

export interface SubscribeOnSavedMethodParams {
  /** Our operation key: stamped on the standing order (`Description`), which findRecurringByReference matches. */
  reference: string;
  /** The SUMIT customer of the first payment. */
  customerId: string;
  /**
   * The id of the first payment's method (`SumitBillingPayment.paymentMethod.id`). It does not bind
   * later charges: a scheduled one ran on the customer's active card, which a declined attempt had
   * changed (recorded 2026-12-16).
   */
  paymentMethodId: string;
  /** The final amount of each charge, VAT included. */
  amount: SumitMoney;
  item: { name: string; id?: number };
  /**
   * The first charge's date, `YYYY-MM-DD`: one period after the checkout, whose payment covered
   * the first period. Omitted, SUMIT charges today.
   */
  dateStart?: string;
}

export interface SubscribeOnSavedMethodValue {
  recurringItemId: string;
  customerId: string;
  /** The charge made today: null when the first charge is on a later `dateStart`. */
  payment: SumitBillingPayment | null;
  documentId: string | null;
}

/** swagger `Typed.RecurringCustomerItem`, normalized. */
export interface SumitStandingOrder {
  recurringItemId: string;
  status: RecurringStatus;
  /** SUMIT's status number, for logs. */
  providerStatus: string | null;
  /** SUMIT says the customer canceled it on SUMIT's own pages. */
  canceledBy?: 'customer';
  /** Our reference, when we created it. */
  description: string | null;
  /** In minor units, when SUMIT's price is a whole number of them. */
  unitAmountMinor: number | null;
  quantity: number | null;
  /** Item.Currency, when stated. */
  currency: string | null;
  dateStart: string | null;
  /** SUMIT keeps this date on a canceled item too (recorded): only `status` says whether it will be charged. */
  dateNextBilling: string | null;
}

export interface SumitStandingOrders {
  listedFrom: Date;
  items: SumitStandingOrder[];
  /** An unreadable item may carry any reference. */
  unreadable: number;
}

/** A SUMIT customer: its id (a positive integer, as a string) or our ExternalIdentifier. */
export type SumitCustomerRef = { id: string } | { externalIdentifier: string };

export interface ListWindow {
  /**
   * The window to list (`Date_From` / `Date_To`). It must cover the checkout with a margin: the
   * time zone SUMIT applies to it is unverified.
   */
  from: Date;
  to: Date;
  /** At most this many requests (default 20). Beyond it the listing is incomplete. */
  maxPages?: number;
}

export type SumitBillingOperation = 'beginCheckout' | 'subscribeOnSavedMethod' | 'cancelRecurring';

/**
 * - beginCheckout moves no money: a page whose answer was lost has a link nobody holds.
 * - subscribeOnSavedMethod takes no idempotency key: after a lost answer, look the standing order
 *   up by reference first (`reference_lookup`). SUMIT documents no bound on when it becomes
 *   visible (rule N2), so absence never permits a second one.
 * - cancelRecurring is safe to repeat.
 */
export const SUMIT_BILLING_CAPABILITIES: OperationCapabilities<SumitBillingOperation> = Object.freeze({
  beginCheckout: Object.freeze({ idempotency: 'none', visibilityBoundSeconds: null, movesMoney: false }),
  subscribeOnSavedMethod: Object.freeze({ idempotency: 'reference_lookup', visibilityBoundSeconds: null, movesMoney: true }),
  cancelRecurring: Object.freeze({ idempotency: 'none', visibilityBoundSeconds: null, movesMoney: false }),
} as const);
