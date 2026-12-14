/**
 * SUMIT token payments (design D18): the card is entered on SUMIT's hosted page in
 * `Mode=TokenizeOnly`, then our server makes exactly one money call with the token.
 *
 * Every method returns a typed result and never throws for a provider failure. Field names are
 * from the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json (the June 2026 copy);
 * each request names its schema.
 *
 * A money call is `ok` only when SUMIT clearly reports exactly the result asked for, and
 * `rejected` only when it clearly reports a decline that created nothing. Anything else is
 * `unknown_outcome`, carrying as `evidence` the ids the response named, and is resolved by the
 * lookups (whose rules are in evidence.ts), never by sending again. A field SUMIT sent that
 * cannot be read, or that contradicts another, makes the answer unclear.
 *
 * Inputs are copied before the first `await`: what is sent and what the answer is checked
 * against are the same values, whatever the caller does to its objects meanwhile.
 *
 * UNVERIFIED until the SUMIT test organization shows it (docs/sandbox-checklist.md):
 * - which parameters the tokenize return URL carries, whether the hosted page performs 3-D
 *   Secure, and whether its link expires;
 * - the token's lifetime, and whether it can be used again;
 * - whether a declined `/billing/recurring/charge/` still creates a standing order or a document;
 * - what a BusinessError on a money call means (today `unknown_outcome`);
 * - that `Payment.Amount` is the amount charged (VAT included);
 * - the paging and time zone of `/billing/payments/list/`;
 * - that `RecurringCustomerItem.Description` keeps what we sent.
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
  /** swagger `Payments_Charge_Request` → Data.Payment, CustomerID, DocumentID, DocumentNumber, DocumentDownloadURL */
  CHARGE: '/billing/payments/charge/',
  /** swagger `Recurring_Charge_Request` → Data.Payment, RecurringCustomerItemIDs, CustomerID, DocumentID, DocumentDownloadURL */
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
/** swagger `Typed.PaymentMethodType`: Other 0, CreditCard 1, DirectDebit 2, as the number or the name. */
const PAYMENT_METHOD_TYPE = new Map<unknown, 'other' | 'credit_card' | 'direct_debit'>([
  [0, 'other'],
  [1, 'credit_card'],
  [2, 'direct_debit'],
  ['Other', 'other'],
  ['CreditCard', 'credit_card'],
  ['DirectDebit', 'direct_debit'],
]);
/** swagger `CustomerSearchMode.ExternalIdentifier`. */
const SEARCH_BY_EXTERNAL_IDENTIFIER = 2;
/** swagger `PaymentMethodType.CreditCard`. */
const PAYMENT_METHOD_CREDIT_CARD = 1;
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

/**
 * One field as read: absent, a value, or sent but unreadable. For an int64 field the swagger
 * types as non-nullable, 0 is .NET's default and so means "none".
 */
type Read<T> = { state: 'absent' } | { state: 'value'; value: T } | { state: 'unreadable' };
const ABSENT = { state: 'absent' } as const;
const UNREADABLE = { state: 'unreadable' } as const;

function readId(v: unknown): Read<string> {
  if (v === undefined || v === null || v === 0) return ABSENT;
  const id = idOrNull(v);
  return id === null ? UNREADABLE : { state: 'value', value: id };
}

function readIdList(v: unknown): Read<string[]> {
  if (v === undefined || v === null) return ABSENT;
  if (!Array.isArray(v)) return UNREADABLE;
  const ids = v.map(idOrNull);
  return ids.every((x): x is string => x !== null) ? { state: 'value', value: ids } : UNREADABLE;
}

function readEnum<T>(v: unknown, map: ReadonlyMap<unknown, T>): Read<T> {
  if (v === undefined || v === null) return ABSENT;
  const value = map.get(v);
  return value === undefined ? UNREADABLE : { state: 'value', value };
}

/** SUMIT's decimal amount in minor units: absent when 0 or missing, a value only when exact cents. */
function readAmount(v: unknown): Read<number> {
  if (v === undefined || v === null || v === 0) return ABSENT;
  const amount = numOrNull(v);
  if (amount === null || amount < 0) return UNREADABLE;
  const minor = Math.round(amount * 100);
  return minor > 0 && minor <= SUMIT_MAX_AMOUNT_MINOR && toMajor(minor) === amount ? { state: 'value', value: minor } : UNREADABLE;
}

const valueOrNull = <T>(r: Read<T>): T | null => (r.state === 'value' ? r.value : null);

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

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** swagger `Typed.Payment`. Returns null when it has no usable id. */
export function parseSumitPayment(raw: unknown): SumitTokenPayment | null {
  if (!isObject(raw)) return null;
  const paymentId = idOrNull(raw.ID);
  if (paymentId === null) return null;
  const unreadable: string[] = [];
  const note = <T>(field: string, r: Read<T>): Read<T> => {
    if (r.state === 'unreadable') unreadable.push(field);
    return r;
  };
  const customerId = note('Payment.CustomerID', readId(raw.CustomerID));
  const amount = note('Payment.Amount', readAmount(raw.Amount));
  const currency = note('Payment.Currency', readEnum(raw.Currency, DOCUMENT_CURRENCY));
  const recurring = note('Payment.RecurringCustomerItemIDs', readIdList(raw.RecurringCustomerItemIDs));
  let paymentMethod: SumitTokenPayment['paymentMethod'] = null;
  if (isObject(raw.PaymentMethod)) {
    const type = note('Payment.PaymentMethod.Type', readEnum(raw.PaymentMethod.Type, PAYMENT_METHOD_TYPE));
    const pmCustomer = note('Payment.PaymentMethod.CustomerID', readId(raw.PaymentMethod.CustomerID));
    paymentMethod = { type: valueOrNull(type), customerId: valueOrNull(pmCustomer) };
  } else if (raw.PaymentMethod !== undefined && raw.PaymentMethod !== null) {
    unreadable.push('Payment.PaymentMethod');
  }
  const minor = valueOrNull(amount);
  const cur = valueOrNull(currency);
  return {
    paymentId,
    customerId: valueOrNull(customerId),
    status: mapPaymentStatus(raw.ValidPayment),
    amount: minor !== null && cur !== null ? { amountMinor: minor, currency: cur } : null,
    authNumber: strOrNull(raw.AuthNumber),
    date: strOrNull(raw.Date),
    paymentMethod,
    recurringItemIds: recurring.state === 'value' ? recurring.value : recurring.state === 'unreadable' ? 'unreadable' : null,
    providerStatus: strOrNull(raw.Status),
    providerStatusDescription: strOrNull(raw.StatusDescription),
    unreadable,
  };
}

/** swagger `RecurringCustomerItem`. Returns null when it has no usable id. */
export function parseSumitRecurringItem(raw: unknown): SumitTokenRecurringItem | null {
  if (!isObject(raw)) return null;
  const recurringItemId = idOrNull(raw.ID);
  if (recurringItemId === null) return null;
  return {
    recurringItemId,
    status: mapRecurringStatus(raw.Status),
    providerStatus: typeof raw.Status === 'number' || typeof raw.Status === 'string' ? String(raw.Status) : null,
    description: strOrNull(raw.Description),
    unitPrice: numOrNull(raw.UnitPrice),
    quantity: numOrNull(raw.Quantity),
    dateStart: strOrNull(raw.Date_Start),
    dateNextBilling: strOrNull(raw.Date_NextBilling),
  };
}

const sameMoney = (a: SumitMoney | null, b: SumitMoney) => !!a && a.amountMinor === b.amountMinor && a.currency === b.currency;
const describeMoney = (m: SumitMoney | null) => (m ? `${m.amountMinor} ${m.currency} minor units` : 'missing or unreadable');

/** A money call's `Data`, read field by field: what it says, what it could not say. */
interface MoneyAnswer {
  payment: SumitTokenPayment | null;
  customerId: string | null;
  documentId: string | null;
  /** `RecurringCustomerItemIDs` of a recurring charge; absent for a one-off charge. */
  created: Read<string[]>;
  /** A document was made: an id, a number or a download link. */
  documentMade: boolean;
  unreadable: string[];
  /** Every id the answer named, for the error's evidence. */
  evidence: Record<string, string>;
}

/**
 * Reads only the fields the endpoint's response schema has: `Payments_Charge_Response` (Payment,
 * DocumentID, DocumentNumber, CustomerID, DocumentDownloadURL) or `Recurring_Charge_Response`
 * (Payment, DocumentID, CustomerID, DocumentDownloadURL, RecurringCustomerItemIDs).
 */
function readMoneyAnswer(v: unknown, endpoint: 'charge' | 'recurring'): MoneyAnswer {
  const data = isObject(v) ? v : {};
  const payment = parseSumitPayment(data.Payment);
  const unreadable = [...(payment?.unreadable ?? [])];
  if (data.Payment !== undefined && data.Payment !== null && payment === null) unreadable.push('Payment');
  const read = <T>(field: string, r: Read<T>): Read<T> => {
    if (r.state === 'unreadable') unreadable.push(field);
    return r;
  };
  const customerId = read('CustomerID', readId(data.CustomerID));
  const documentId = read('DocumentID', readId(data.DocumentID));
  const documentNumber: Read<string> = endpoint === 'charge' ? read('DocumentNumber', readId(data.DocumentNumber)) : ABSENT;
  const created: Read<string[]> = endpoint === 'recurring' ? read('RecurringCustomerItemIDs', readIdList(data.RecurringCustomerItemIDs)) : ABSENT;
  const evidence: Record<string, string> = {};
  if (payment) evidence.paymentId = payment.paymentId;
  if (customerId.state === 'value') evidence.customerId = customerId.value;
  if (documentId.state === 'value') evidence.documentId = documentId.value;
  if (created.state === 'value' && created.value.length > 0) evidence.recurringItemIds = created.value.join(',');
  if (payment && Array.isArray(payment.recurringItemIds) && payment.recurringItemIds.length > 0) {
    evidence.paymentRecurringItemIds = payment.recurringItemIds.join(',');
  }
  return {
    payment,
    customerId: valueOrNull(customerId),
    documentId: valueOrNull(documentId),
    created,
    documentMade: documentId.state !== 'absent' || documentNumber.state !== 'absent' || isNonEmpty(data.DocumentDownloadURL),
    unreadable,
    evidence,
  };
}

/** Facts in the answer that contradict each other or the request; empty when there are none. */
function contradictions(a: MoneyAnswer, p: Purchase): string[] {
  const found: string[] = [];
  const pay = a.payment;
  if (!pay) return found;
  const customers = new Set([a.customerId, pay.customerId, pay.paymentMethod?.customerId ?? null].filter((x): x is string => x !== null));
  if (customers.size > 1) found.push(`it names customers ${[...customers].join(', ')}`);
  if (pay.paymentMethod?.type && pay.paymentMethod.type !== 'credit_card') found.push(`the payment method is ${pay.paymentMethod.type}, not the card sent`);
  if (pay.amount && !sameMoney(pay.amount, p.amount)) found.push(`the payment is ${describeMoney(pay.amount)}, not the ${describeMoney(p.amount)} sent`);
  return found;
}

function unclear(what: string, why: string, lookup: string, answer?: MoneyAnswer) {
  return providerError('unknown_outcome', `SUMIT ${what}: ${why}; reconcile with ${lookup}`, answer ? { evidence: answer.evidence } : {});
}

function declined(what: string, payment: SumitTokenPayment) {
  return providerError('rejected', `SUMIT ${what}: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
    ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
  });
}

/** A list that names at least one id. */
const namesAny = (ids: string[] | 'unreadable' | null) => ids === 'unreadable' || (ids !== null && ids.length > 0);

function customerRefBody(customer: SumitCustomerRef | undefined): Record<string, unknown> | undefined {
  if (!isObject(customer)) return undefined;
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
   * Open SUMIT's hosted card page in `Mode=TokenizeOnly`. Moves no money, so a failure here is a
   * read-like `unavailable` and may be retried. The page is treated as never expiring (rule N32):
   * the swagger documents no expiry.
   */
  async beginTokenize(params: BeginTokenizeParams): Promise<ReadResult<BeginTokenizeValue>> {
    if (!params || !isNonEmpty(params.identifier)) return invalid('identifier is required');
    if (!isNonEmpty(params.redirectUrl)) return invalid('redirectUrl is required');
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
    const url = isObject(r.value) ? r.value.RedirectURL : undefined;
    if (!isNonEmpty(url)) return providerError('unavailable', 'SUMIT beginredirect: Success without Data.RedirectURL');
    return providerOk({ redirectUrl: url });
  }

  /**
   * One charge with a card token (`/billing/payments/charge/`).
   * - `ok`: a valid card payment of exactly `amount`, tied to no standing order, with every field
   *   readable and nothing contradictory.
   * - `rejected`: the payment is reported invalid (`ValidPayment: false`), no document was made,
   *   and nothing is contradictory or unreadable.
   * - `unknown_outcome` (with `evidence`): anything else. Resolve with findPaymentByReference.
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
    const a = readMoneyAnswer(r.value, 'charge');
    const pay = a.payment;
    if (!pay) return unclear(what, 'Success without a readable Data.Payment', lookup, a);
    if (a.unreadable.length > 0) return unclear(what, `unreadable ${a.unreadable.join(', ')}`, lookup, a);
    const bad = contradictions(a, p);
    // swagger `Typed.Payment.RecurringCustomerItemIDs`: "Relevant only for payments originating
    // from recurring payments". On a one-off charge any id contradicts the request.
    if (namesAny(pay.recurringItemIds)) bad.push('the payment names standing orders');
    if (bad.length > 0) return unclear(what, bad.join('; '), lookup, a);
    if (pay.status === 'failed') {
      return a.documentMade ? unclear(what, `payment ${pay.paymentId} is declined but a document was made`, lookup, a) : declined(what, pay);
    }
    if (pay.status !== 'succeeded') return unclear(what, `payment ${pay.paymentId} has no ValidPayment`, lookup, a);
    if (!pay.amount) return unclear(what, `payment ${pay.paymentId} is valid but has no amount`, lookup, a);
    return providerOk({ payment: pay, customerId: a.customerId ?? pay.customerId, documentId: a.documentId });
  }

  /**
   * One monthly standing order with a card token (`/billing/recurring/charge/`); SUMIT charges the
   * first month now (`Date_Start` omitted: swagger "Defaults to the current date").
   * - `ok`: a valid card payment of exactly `amount` and exactly one standing order, named
   *   consistently by the answer and the payment, every field readable, nothing contradictory.
   * - `rejected`: the payment is invalid, SUMIT says with an explicit empty list (and no ids on the
   *   payment) that it created no standing order, no document was made, and nothing else is unclear.
   * - `unknown_outcome` (with `evidence`): anything else. Resolve the standing order with
   *   findRecurringByReference and the first payment with findPaymentByReference.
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
    const lookup = 'findRecurringByReference and findPaymentByReference';
    const a = readMoneyAnswer(r.value, 'recurring');
    const pay = a.payment;
    if (!pay) return unclear(what, 'Success without a readable Data.Payment', lookup, a);
    if (a.unreadable.length > 0) return unclear(what, `unreadable ${a.unreadable.join(', ')}`, lookup, a);
    const bad = contradictions(a, p);
    if (bad.length > 0) return unclear(what, bad.join('; '), lookup, a);
    const created = a.created.state === 'value' ? a.created.value : null;
    const onPayment = pay.recurringItemIds;

    if (pay.status === 'failed') {
      if (created !== null && created.length === 0 && !namesAny(onPayment) && !a.documentMade) return declined(what, pay);
      return unclear(what, `payment ${pay.paymentId} is declined but a standing order or document may exist`, lookup, a);
    }
    if (created === null || created.length !== 1) {
      return unclear(what, `standing orders: ${created === null ? 'missing' : created.length}`, lookup, a);
    }
    const one = created[0];
    if (onPayment !== null && !(Array.isArray(onPayment) && onPayment.length === 1 && onPayment[0] === one)) {
      return unclear(what, `the payment names other standing orders than the answer (${one})`, lookup, a);
    }
    if (pay.status !== 'succeeded') return unclear(what, `standing order ${one} was created but payment ${pay.paymentId} is ${pay.status}`, lookup, a);
    if (!pay.amount) return unclear(what, `payment ${pay.paymentId} is valid but has no amount`, lookup, a);
    return providerOk({ recurringItemId: one, payment: pay, customerId: a.customerId ?? pay.customerId, documentId: a.documentId });
  }

  /**
   * Reconcile a charge that ended in `unknown_outcome`: list every payment in the window
   * (`/billing/payments/list/`, at most `maxPages` requests).
   *
   * No payment field carries our reference (swagger `Typed.Payment`), so no payment can be proven
   * ours and this never returns `found`. It returns `proven_absent` only when the listing is
   * complete, readable and empty. Otherwise `unknown`, with every payment in the window as a
   * candidate. `proven_absent` describes the listing now; whether it permits charging again is
   * the core's lookupPermitsCreate, which says no without a visibility bound (rule N2).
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
      const data = isObject(r.value) ? r.value : {};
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
   * the listing may be ours; `proven_absent` only from a readable listing with no items; otherwise
   * `unknown` with candidates. See evidence.ts and, for whether absence permits a create, the
   * core's lookupPermitsCreate (rule N2).
   * UNVERIFIED: whether canceled items are listed with `IncludeInactive`; whether a customer that
   * does not exist is a BusinessError (`rejected`).
   */
  async findRecurringByReference(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitTokenRecurringItem>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    const ref = customerRefBody(customer);
    if (!ref) return invalid('customer needs a positive integer id (as a string) or an externalIdentifier');

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.RECURRING_LIST, { Customer: ref, IncludeInactive: true });
    if (!r.ok) return r;
    const rows = isObject(r.value) ? r.value.RecurringItems : undefined;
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
