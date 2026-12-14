/**
 * SUMIT token payments (design D18): the card is entered on SUMIT's hosted page in
 * `Mode=TokenizeOnly`, then our server makes exactly one money call with the token.
 *
 * Every method returns a typed result and never throws for a provider failure. Field names are
 * from the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json (the June 2026 copy);
 * each request names its schema.
 *
 * A money call is `ok` only when SUMIT clearly reports exactly the result asked for: a valid
 * payment of the amount and currency sent, with nothing in the response that contradicts the
 * request. `rejected` only when the payment is reported invalid (`ValidPayment: false`) and the
 * response shows nothing else was created. Anything else is `unknown_outcome`, resolved by the
 * lookups (whose rules are in evidence.ts), never by sending again.
 *
 * Inputs are copied before the first `await`: what is sent and what the answer is checked
 * against are the same values, whatever the caller does to its objects meanwhile.
 *
 * UNVERIFIED until the SUMIT test organization shows it (docs/sandbox-checklist.md):
 * - which parameters the tokenize return URL carries (token, expiration, `Identifier`);
 * - whether the hosted page performs 3-D Secure;
 * - the token's lifetime, and whether it can be used again (for example for renewals);
 * - whether a declined `/billing/recurring/charge/` still creates a standing order;
 * - what a BusinessError on a money call means (today `unknown_outcome`);
 * - that `Payment.Amount` is the amount charged (VAT included);
 * - the paging of `/billing/payments/list/` (`StartIndex` taken as a row offset);
 * - that `RecurringCustomerItem.Description` echoes what we sent.
 */
import {
  providerError,
  providerOk,
  type Lookup,
  type MutationResult,
  type ReadResult,
} from '@nehorai/payments';
import { SUMIT_API_BASE } from '../sumit-types.js';
import { classifyPayments, classifyRecurringItems, decideLookup } from './evidence.js';
import { mapPaymentStatus, mapRecurringStatus } from './status.js';
import { callSumit, type SumitTransportConfig } from './transport.js';
import {
  SUMIT_MAX_AMOUNT_MINOR,
  type BeginTokenizeParams,
  type BeginTokenizeValue,
  type ChargeWithTokenParams,
  type ChargeWithTokenValue,
  type FindPaymentByReferenceParams,
  type SubscribeWithTokenParams,
  type SubscribeWithTokenValue,
  type SumitCustomerRef,
  type SumitMoney,
  type SumitTokenCurrency,
  type SumitTokenPayment,
  type SumitTokenPaymentsConfig,
  type SumitTokenRecurringItem,
} from './types.js';

export const SUMIT_TOKEN_ENDPOINTS = {
  /** swagger `CreditGuy_Gateway_BeginRedirect_Request` → Data.RedirectURL */
  BEGIN_TOKENIZE: '/creditguy/gateway/beginredirect/',
  /** swagger `Payments_Charge_Request` → Data.Payment, Data.CustomerID, Data.DocumentID */
  CHARGE: '/billing/payments/charge/',
  /** swagger `Recurring_Charge_Request` → Data.Payment, Data.RecurringCustomerItemIDs, Data.CustomerID, Data.DocumentID */
  RECURRING_CHARGE: '/billing/recurring/charge/',
  /** swagger `Payments_List_Request` → Data.Payments, Data.HasNextPage */
  PAYMENTS_LIST: '/billing/payments/list/',
  /** swagger `Recurring_ListForCustomer_Request` → Data.RecurringItems */
  RECURRING_LIST: '/billing/recurring/listforcustomer/',
} as const;

/** swagger `OfficeGuy.Apps.CreditGuy.Typed.ExternalTokenizeMode`: TokenizeOnly (0). */
const TOKENIZE_ONLY = 0;
/** swagger `CreditGuy_Typed_Currency`: ILS 0, USD 1, EURO 2 (named EURO, so sent as the number). */
const GATEWAY_CURRENCY = new Map<SumitTokenCurrency, number>([
  ['ILS', 0],
  ['USD', 1],
  ['EUR', 2],
]);
/** swagger `Accounting_Typed_DocumentCurrency`: ILS 0, USD 1, EUR 2, as the number or the name. */
const DOCUMENT_CURRENCY = new Map<unknown, SumitTokenCurrency>([
  [0, 'ILS'],
  [1, 'USD'],
  [2, 'EUR'],
  ['ILS', 'ILS'],
  ['USD', 'USD'],
  ['EUR', 'EUR'],
]);
/** swagger `CustomerSearchMode.ExternalIdentifier`. */
const SEARCH_BY_EXTERNAL_IDENTIFIER = 2;
/** swagger `PaymentMethod.Type.CreditCard`. */
const PAYMENT_METHOD_CREDIT_CARD = 1;
/** swagger `CreditGuy_Gateway_BeginRedirect_Request.RedirectURL`: max length 255. */
const REDIRECT_URL_MAX = 255;
/** SUMIT documents that the redirect record expires after 15 minutes. */
const TOKENIZE_PAGE_TTL_MS = 15 * 60 * 1000;
/** AbortSignal.timeout accepts at most a 32-bit millisecond count. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** A SUMIT id (int64) as a string, only when it is a positive integer we hold exactly. */
function idOrNull(v: unknown): string | null {
  if (isPositiveSafeInt(v)) return String(v);
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))) return v;
  return null;
}

/** A list of ids: null when absent, 'unreadable' when present but not all positive integer ids. */
function idListOrNull(v: unknown): string[] | 'unreadable' | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) return 'unreadable';
  const ids = v.map(idOrNull);
  return ids.every((x): x is string => x !== null) ? ids : 'unreadable';
}

/** A list that names at least one id, or cannot be read (and so may name one). */
const namesAny = (ids: string[] | 'unreadable' | null) => ids === 'unreadable' || (ids !== null && ids.length > 0);

function invalid(message: string) {
  return providerError('invalid_request', message);
}

function checkMoney(m: SumitMoney | undefined, what: string): string | undefined {
  if (!m || !Number.isSafeInteger(m.amountMinor) || m.amountMinor <= 0 || m.amountMinor > SUMIT_MAX_AMOUNT_MINOR) {
    return `${what}.amountMinor must be an integer from 1 to ${SUMIT_MAX_AMOUNT_MINOR}`;
  }
  if (!GATEWAY_CURRENCY.has(m.currency)) return `${what}.currency must be one of ${[...GATEWAY_CURRENCY.keys()].join(', ')}`;
  return undefined;
}

/** Minor units to SUMIT's decimal amount (two decimals for these currencies). */
const toMajor = (amountMinor: number): number => amountMinor / 100;

/** SUMIT's decimal amount to minor units, only when it is exactly a positive number of cents. */
function toMinorOrNull(v: unknown): number | null {
  const amount = numOrNull(v);
  if (amount === null || amount <= 0) return null;
  const minor = Math.round(amount * 100);
  return minor > 0 && minor <= SUMIT_MAX_AMOUNT_MINOR && toMajor(minor) === amount ? minor : null;
}

/** A purchase, validated and copied: what is sent and what the answer is checked against. */
interface Purchase {
  reference: string;
  customer: { externalIdentifier: string; name: string; email?: string; phone?: string };
  card: { token: string; expirationMonth: number; expirationYear: number; citizenId?: string; cvv?: string };
  amount: SumitMoney;
  item: { name: string; id?: number };
  description?: string;
}

function snapshotPurchase(p: ChargeWithTokenParams | SubscribeWithTokenParams): Purchase | string {
  if (!p || !isNonEmpty(p.reference)) return 'reference is required';
  const c = p.customer;
  if (!c || !isNonEmpty(c.externalIdentifier)) return 'customer.externalIdentifier is required';
  if (!isNonEmpty(c.name)) return 'customer.name is required';
  const k = p.card;
  if (!k || !isNonEmpty(k.token)) return 'card.token is required';
  if (!Number.isInteger(k.expirationMonth) || k.expirationMonth < 1 || k.expirationMonth > 12) return 'card.expirationMonth must be 1-12';
  if (!Number.isInteger(k.expirationYear) || k.expirationYear < 2000 || k.expirationYear > 2100) return 'card.expirationYear must be a four-digit year';
  const i = p.item;
  if (!i || !isNonEmpty(i.name)) return 'item.name is required';
  if (i.id !== undefined && !isPositiveSafeInt(i.id)) return 'item.id must be a positive integer';
  const bad = checkMoney(p.amount, 'amount');
  if (bad) return bad;
  const description = 'description' in p ? p.description : undefined;
  return {
    reference: p.reference,
    customer: {
      externalIdentifier: c.externalIdentifier,
      name: c.name,
      ...(c.email ? { email: c.email } : {}),
      ...(c.phone ? { phone: c.phone } : {}),
    },
    card: {
      token: k.token,
      expirationMonth: k.expirationMonth,
      expirationYear: k.expirationYear,
      ...(k.citizenId ? { citizenId: k.citizenId } : {}),
      ...(k.cvv ? { cvv: k.cvv } : {}),
    },
    amount: { amountMinor: p.amount.amountMinor, currency: p.amount.currency },
    item: { name: i.name, ...(i.id !== undefined ? { id: i.id } : {}) },
    ...(typeof description === 'string' && description !== '' ? { description } : {}),
  };
}

/** swagger `Accounting_Typed_Customer`, `Typed.PaymentMethod` and the line's `Item`. */
function purchaseBody(p: Purchase) {
  return {
    Customer: {
      ExternalIdentifier: p.customer.externalIdentifier,
      SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER,
      Name: p.customer.name,
      ...(p.customer.email ? { EmailAddress: p.customer.email } : {}),
      ...(p.customer.phone ? { Phone: p.customer.phone } : {}),
    },
    PaymentMethod: {
      Type: PAYMENT_METHOD_CREDIT_CARD,
      CreditCard_Token: p.card.token,
      CreditCard_ExpirationMonth: p.card.expirationMonth,
      CreditCard_ExpirationYear: p.card.expirationYear,
      ...(p.card.citizenId ? { CreditCard_CitizenID: p.card.citizenId } : {}),
      ...(p.card.cvv ? { CreditCard_CVV: p.card.cvv } : {}),
    },
    item: { Name: p.item.name, ...(p.item.id !== undefined ? { ID: p.item.id } : {}) },
  };
}

/** swagger `Typed.Payment`. Returns null when it has no usable id. */
export function parseSumitPayment(raw: unknown): SumitTokenPayment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const paymentId = idOrNull(p.ID);
  if (paymentId === null) return null;
  const amountMinor = toMinorOrNull(p.Amount);
  const currency = DOCUMENT_CURRENCY.get(p.Currency);
  return {
    paymentId,
    customerId: idOrNull(p.CustomerID),
    status: mapPaymentStatus(p.ValidPayment),
    amount: amountMinor !== null && currency ? { amountMinor, currency } : null,
    authNumber: strOrNull(p.AuthNumber),
    date: strOrNull(p.Date),
    recurringItemIds: idListOrNull(p.RecurringCustomerItemIDs),
    providerStatus: strOrNull(p.Status),
    providerStatusDescription: strOrNull(p.StatusDescription),
  };
}

/** swagger `RecurringCustomerItem`. Returns null when it has no usable id. */
export function parseSumitRecurringItem(raw: unknown): SumitTokenRecurringItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const recurringItemId = idOrNull(r.ID);
  if (recurringItemId === null) return null;
  return {
    recurringItemId,
    status: mapRecurringStatus(r.Status),
    providerStatus: typeof r.Status === 'number' || typeof r.Status === 'string' ? String(r.Status) : null,
    description: strOrNull(r.Description),
    unitPrice: numOrNull(r.UnitPrice),
    quantity: numOrNull(r.Quantity),
    dateStart: strOrNull(r.Date_Start),
    dateNextBilling: strOrNull(r.Date_NextBilling),
  };
}

const sameMoney = (a: SumitMoney | null, b: SumitMoney) => !!a && a.amountMinor === b.amountMinor && a.currency === b.currency;
const describeMoney = (m: SumitMoney | null) => (m ? `${m.amountMinor} ${m.currency} minor units` : 'missing or unreadable');

/** Two ids that are both present and differ. */
const conflict = (a: string | null, b: string | null) => a !== null && b !== null && a !== b;

/** A response's `Data`, as an object. */
const dataOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function unclear(what: string, why: string, lookup: string) {
  return providerError('unknown_outcome', `SUMIT ${what}: ${why}; reconcile with ${lookup}`);
}

function declined(what: string, payment: SumitTokenPayment) {
  return providerError('rejected', `SUMIT ${what}: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
    ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
  });
}

function customerRefBody(customer: SumitCustomerRef | undefined): Record<string, unknown> | undefined {
  if (!customer || typeof customer !== 'object') return undefined;
  if ('id' in customer) {
    const id = typeof customer.id === 'string' ? idOrNull(customer.id) : null;
    return id === null ? undefined : { ID: Number(id) };
  }
  return isNonEmpty(customer.externalIdentifier)
    ? { ExternalIdentifier: customer.externalIdentifier, SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER }
    : undefined;
}

export class SumitTokenPayments {
  private readonly transport: SumitTransportConfig;

  constructor(config: SumitTokenPaymentsConfig) {
    if (!isPositiveSafeInt(config.companyId)) throw new Error('SumitTokenPayments: companyId must be a positive integer');
    if (!isNonEmpty(config.apiKey)) throw new Error('SumitTokenPayments: apiKey is required');
    const timeoutMs = config.timeoutMs ?? 60_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`SumitTokenPayments: timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
    }
    const f = config.fetch ?? globalThis.fetch;
    if (typeof f !== 'function') throw new Error('SumitTokenPayments: no fetch available');
    this.transport = {
      companyId: config.companyId,
      apiKey: config.apiKey,
      baseUrl: (config.baseUrl ?? SUMIT_API_BASE).replace(/\/+$/, ''),
      timeoutMs,
      fetch: f,
    };
  }

  /**
   * Open SUMIT's hosted card page in `Mode=TokenizeOnly`. Moves no money; an abandoned page
   * expires after 15 minutes, so a failure here is a read-like `unavailable` and may be retried.
   */
  async beginTokenize(params: BeginTokenizeParams): Promise<ReadResult<BeginTokenizeValue>> {
    if (!params || !isNonEmpty(params.identifier)) return invalid('identifier is required');
    if (!isNonEmpty(params.redirectUrl) || params.redirectUrl.length > REDIRECT_URL_MAX) {
      return invalid(`redirectUrl is required and at most ${REDIRECT_URL_MAX} characters`);
    }
    const currency = params.currency === undefined ? undefined : GATEWAY_CURRENCY.get(params.currency);
    if (params.currency !== undefined && currency === undefined) return invalid(`currency must be one of ${[...GATEWAY_CURRENCY.keys()].join(', ')}`);

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.BEGIN_TOKENIZE, {
      Mode: TOKENIZE_ONLY,
      Identifier: params.identifier,
      RedirectURL: params.redirectUrl,
      ...(currency !== undefined ? { Currency: currency } : {}),
      ...(params.merchantNumber ? { MerchantNumber: params.merchantNumber } : {}),
    });
    if (!r.ok) return r;
    const url = dataOf(r.value).RedirectURL;
    if (!isNonEmpty(url)) return providerError('unavailable', 'SUMIT beginredirect: Success without Data.RedirectURL');
    return providerOk({ redirectUrl: url, expiresAt: new Date(Date.now() + TOKENIZE_PAGE_TTL_MS) });
  }

  /**
   * One charge with a card token (`/billing/payments/charge/`).
   * - `ok`: a valid payment of exactly `amount`, tied to no standing order, whose customer agrees
   *   with the response's.
   * - `rejected`: the payment is reported invalid (`ValidPayment: false`), with nothing contradictory.
   * - `unknown_outcome`: anything else. Resolve with findPaymentByReference, never by charging again.
   */
  async chargeWithToken(params: ChargeWithTokenParams): Promise<MutationResult<ChargeWithTokenValue>> {
    const p = snapshotPurchase(params);
    if (typeof p === 'string') return invalid(p);
    const { Customer, PaymentMethod, item } = purchaseBody(p);

    const r = await callSumit(this.transport, 'mutation', SUMIT_TOKEN_ENDPOINTS.CHARGE, {
      Customer,
      PaymentMethod,
      // swagger `ChargeItem`: UnitPrice ("Required field") is the amount; Item.Price is only the catalog price.
      Items: [{ Item: item, Quantity: 1, UnitPrice: toMajor(p.amount.amountMinor), Currency: p.amount.currency, Description: p.reference }],
      // `amount` is the final amount charged; SUMIT's own default is false (VAT added on top).
      VATIncluded: true,
      ...(p.description ? { DocumentDescription: p.description } : {}),
    });
    if (!r.ok) return r;
    const what = 'payments/charge';
    const lookup = 'findPaymentByReference';
    const data = dataOf(r.value);
    const payment = parseSumitPayment(data.Payment);
    if (!payment) return unclear(what, 'Success without a readable Data.Payment', lookup);
    // swagger `Typed.Payment.RecurringCustomerItemIDs`: "Relevant only for payments originating
    // from recurring payments". On a one-off charge any id contradicts the request.
    if (namesAny(payment.recurringItemIds)) return unclear(what, `payment ${payment.paymentId} names standing orders`, lookup);
    const customerId = idOrNull(data.CustomerID);
    if (conflict(customerId, payment.customerId)) {
      return unclear(what, `the response names customer ${customerId} and the payment customer ${payment.customerId}`, lookup);
    }
    if (payment.status === 'failed') return declined(what, payment);
    if (payment.status !== 'succeeded') return unclear(what, `payment ${payment.paymentId} has no ValidPayment`, lookup);
    if (!sameMoney(payment.amount, p.amount)) {
      return unclear(what, `payment ${payment.paymentId} is valid but its amount (${describeMoney(payment.amount)}) is not the ${describeMoney(p.amount)} sent`, lookup);
    }
    return providerOk({ payment, customerId: customerId ?? payment.customerId, documentId: idOrNull(data.DocumentID) });
  }

  /**
   * One monthly standing order with a card token (`/billing/recurring/charge/`); SUMIT charges the
   * first month now (`Date_Start` omitted: swagger "Defaults to the current date").
   * - `ok`: a valid first payment of exactly `amount` and exactly one standing order, named
   *   consistently by the response and the payment, with agreeing customers.
   * - `rejected`: the payment is invalid and SUMIT says, with an explicit empty list and no ids on
   *   the payment, that it created no standing order.
   * - `unknown_outcome`: anything else. Resolve with findRecurringByReference.
   */
  async subscribeWithToken(params: SubscribeWithTokenParams): Promise<MutationResult<SubscribeWithTokenValue>> {
    const p = snapshotPurchase(params);
    if (typeof p === 'string') return invalid(p);
    const { Customer, PaymentMethod, item } = purchaseBody(p);

    const r = await callSumit(this.transport, 'mutation', SUMIT_TOKEN_ENDPOINTS.RECURRING_CHARGE, {
      Customer,
      PaymentMethod,
      // swagger `ChargeRecurringItem`: the price is the sibling UnitPrice (not Item.Price);
      // Recurrence 0 = continuous; Description is the "Recurring record description".
      Items: [
        {
          Item: item,
          Quantity: 1,
          UnitPrice: toMajor(p.amount.amountMinor),
          Currency: p.amount.currency,
          Duration_Months: 1,
          Recurrence: 0,
          Description: p.reference,
        },
      ],
      VATIncluded: true,
    });
    if (!r.ok) return r;
    const what = 'recurring/charge';
    const lookup = 'findRecurringByReference';
    const data = dataOf(r.value);
    const payment = parseSumitPayment(data.Payment);
    if (!payment) return unclear(what, 'Success without a readable Data.Payment', lookup);
    const customerId = idOrNull(data.CustomerID);
    if (conflict(customerId, payment.customerId)) {
      return unclear(what, `the response names customer ${customerId} and the payment customer ${payment.customerId}`, lookup);
    }
    const created = idListOrNull(data.RecurringCustomerItemIDs);
    const onPayment = payment.recurringItemIds;

    if (payment.status === 'failed' && Array.isArray(created) && created.length === 0 && !namesAny(onPayment)) {
      return declined(what, payment);
    }
    if (!Array.isArray(created) || created.length !== 1) {
      return unclear(what, `standing orders: ${created === null ? 'missing' : created === 'unreadable' ? 'unreadable' : created.length}`, lookup);
    }
    const one = created[0];
    if (onPayment !== null && !(Array.isArray(onPayment) && onPayment.length === 1 && onPayment[0] === one)) {
      return unclear(what, `the payment names other standing orders than the response (${one})`, lookup);
    }
    if (payment.status !== 'succeeded') return unclear(what, `standing order ${one} was created but payment ${payment.paymentId} is ${payment.status}`, lookup);
    if (!sameMoney(payment.amount, p.amount)) {
      return unclear(what, `payment ${payment.paymentId} is valid but its amount (${describeMoney(payment.amount)}) is not the ${describeMoney(p.amount)} sent`, lookup);
    }
    return providerOk({ recurringItemId: one, payment, customerId: customerId ?? payment.customerId, documentId: idOrNull(data.DocumentID) });
  }

  /**
   * Reconcile a charge that ended in `unknown_outcome`: list every payment in the window
   * (`/billing/payments/list/`, at most `maxPages` requests).
   *
   * No payment field carries our reference (swagger `Typed.Payment`), so no payment can be proven
   * ours and this never returns `found`. It returns `proven_absent` only when the listing is
   * complete, readable and empty: nothing at all was charged in the window. Otherwise `unknown`,
   * with every payment in the window as a candidate, for an operator to decide. The window shows
   * what SUMIT lists now; SUMIT documents no visibility bound (rule N2). See evidence.ts.
   */
  async findPaymentByReference(reference: string, params: FindPaymentByReferenceParams): Promise<ReadResult<Lookup<SumitTokenPayment>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    if (!params || !(params.from instanceof Date) || !(params.to instanceof Date) || Number.isNaN(+params.from) || Number.isNaN(+params.to) || +params.from > +params.to) {
      return invalid('from and to must be valid dates with from <= to');
    }
    const maxPages = params.maxPages ?? 20;
    if (!Number.isInteger(maxPages) || maxPages < 1) return invalid('maxPages must be a positive integer');
    const window = { Date_From: params.from.toISOString(), Date_To: params.to.toISOString() };

    const payments: SumitTokenPayment[] = [];
    let unreadable = 0;
    let complete = false;
    let offset = 0;
    for (let request = 0; request < maxPages; request++) {
      const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.PAYMENTS_LIST, { ...window, StartIndex: offset });
      if (!r.ok) return r;
      const data = dataOf(r.value);
      const rows = data.Payments;
      if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT payments/list: Success without Data.Payments');
      for (const raw of rows) {
        const payment = parseSumitPayment(raw);
        if (payment) payments.push(payment);
        else unreadable++;
      }
      if (data.HasNextPage === false) {
        complete = true;
        break;
      }
      // Missing or malformed HasNextPage, or a page that promises more but has no rows: the
      // listing cannot be finished.
      if (data.HasNextPage !== true || rows.length === 0) break;
      offset += rows.length;
    }
    const { proven, possible } = classifyPayments(payments);
    return providerOk(decideLookup({ complete, unreadable }, proven, possible));
  }

  /**
   * Find the standing order our reference created, among the customer's items
   * (`/billing/recurring/listforcustomer/` with `IncludeInactive`; one response, no paging).
   * `found` when exactly one item carries our reference as its `Description` and nothing else in
   * the listing may be ours; `proven_absent` only from a readable listing with nothing that may
   * be ours; otherwise `unknown` with candidates. See evidence.ts.
   * UNVERIFIED: whether canceled items are listed with `IncludeInactive`; whether a customer that
   * does not exist is a BusinessError (`rejected`).
   */
  async findRecurringByReference(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitTokenRecurringItem>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    const ref = customerRefBody(customer);
    if (!ref) return invalid('customer needs a positive integer id (as a string) or an externalIdentifier');

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.RECURRING_LIST, { Customer: ref, IncludeInactive: true });
    if (!r.ok) return r;
    const rows = dataOf(r.value).RecurringItems;
    if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT recurring/listforcustomer: Success without Data.RecurringItems');
    const items: SumitTokenRecurringItem[] = [];
    let unreadable = 0;
    for (const raw of rows) {
      const item = parseSumitRecurringItem(raw);
      if (item) items.push(item);
      else unreadable++;
    }
    const { proven, possible } = classifyRecurringItems(reference, items);
    return providerOk(decideLookup({ complete: true, unreadable }, proven, possible));
  }
}
