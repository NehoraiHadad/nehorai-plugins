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
import { judgeMoneyAnswer, moneyEvidence, type MoneyEndpoint } from './answer.js';
import { treeOf } from './json.js';
import { classifyPayments, classifyRecurringItems, decideLookup } from './evidence.js';
import {
  DOCUMENT_CURRENCY,
  PAYMENT_METHOD_TYPE,
  idOrNull,
  isNonEmpty,
  isObject,
  isPositiveSafeInt,
  numOrNull,
  readAmount,
  readEnum,
  readId,
  readIdList,
  strOrNull,
  toMajor,
  valueOrNull,
  type Read,
} from './read.js';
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

export const SUMIT_TOKEN_ENDPOINTS = Object.freeze({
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
} as const);

/** swagger `OfficeGuy.Apps.CreditGuy.Typed.ExternalTokenizeMode`: TokenizeOnly (0). */
const TOKENIZE_ONLY = 0;
/** swagger `CreditGuy_Typed_Currency`: ILS 0, USD 1, EURO 2 (named EURO, so sent as the number). */
const GATEWAY_CURRENCY = new Map<SumitTokenCurrency, number>([
  ['ILS', 0],
  ['USD', 1],
  ['EUR', 2],
]);
/** swagger `CustomerSearchMode.ExternalIdentifier`. */
const SEARCH_BY_EXTERNAL_IDENTIFIER = 2;
/** swagger `PaymentMethodType.CreditCard`. */
const PAYMENT_METHOD_CREDIT_CARD = 1;
/** AbortSignal.timeout accepts at most a 32-bit millisecond count. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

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

/** A purchase, validated and copied: what is sent and what the answer is checked against. */
interface Purchase {
  reference: string;
  customer: { externalIdentifier: string; name: string; email?: string; phone?: string };
  card: { token: string; expirationMonth: number; expirationYear: number; citizenId?: string; cvv?: string };
  amount: SumitMoney;
  item: { name: string; id?: number };
  description?: string;
}

/**
 * Copies every value of the purchase exactly once, then checks the copy: what is checked is what
 * is sent and what the answer is judged against, whatever the caller's objects do meanwhile
 * (getters, later changes).
 */
function snapshotPurchase(params: ChargeWithTokenParams | SubscribeWithTokenParams): Purchase | string {
  if (!params || typeof params !== 'object') return 'the purchase is required';
  const { reference, customer: c, card: k, amount: m, item: i } = params;
  const description = 'description' in params ? params.description : undefined;
  if (!c || typeof c !== 'object') return 'customer.externalIdentifier is required';
  if (!k || typeof k !== 'object') return 'card.token is required';
  if (!i || typeof i !== 'object') return 'item.name is required';
  const { externalIdentifier, name, email, phone } = c;
  const { token, expirationMonth, expirationYear, citizenId, cvv } = k;
  const { name: itemName, id: itemId } = i;
  const amount = m && typeof m === 'object' ? { amountMinor: m.amountMinor, currency: m.currency } : undefined;

  if (!isNonEmpty(reference)) return 'reference is required';
  if (!isNonEmpty(externalIdentifier)) return 'customer.externalIdentifier is required';
  if (!isNonEmpty(name)) return 'customer.name is required';
  if (!isNonEmpty(token)) return 'card.token is required';
  if (!Number.isInteger(expirationMonth) || expirationMonth < 1 || expirationMonth > 12) return 'card.expirationMonth must be 1-12';
  if (!Number.isInteger(expirationYear) || expirationYear < 2000 || expirationYear > 2100) return 'card.expirationYear must be a four-digit year';
  if (!isNonEmpty(itemName)) return 'item.name is required';
  if (itemId !== undefined && !isPositiveSafeInt(itemId)) return 'item.id must be a positive integer';
  const bad = checkMoney(amount, 'amount');
  if (bad || !amount) return bad ?? 'amount is required';
  return {
    reference,
    customer: {
      externalIdentifier,
      name,
      ...(typeof email === 'string' && email !== '' ? { email } : {}),
      ...(typeof phone === 'string' && phone !== '' ? { phone } : {}),
    },
    card: {
      token,
      expirationMonth,
      expirationYear,
      ...(typeof citizenId === 'string' && citizenId !== '' ? { citizenId } : {}),
      ...(typeof cvv === 'string' && cvv !== '' ? { cvv } : {}),
    },
    amount,
    item: { name: itemName, ...(itemId !== undefined ? { id: itemId } : {}) },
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

function unclear(what: string, why: string, lookup: string, evidence: Record<string, string>) {
  return providerError('unknown_outcome', `SUMIT ${what}: ${why}; reconcile with ${lookup}`, { evidence });
}

function declined(what: string, payment: SumitTokenPayment) {
  return providerError('rejected', `SUMIT ${what}: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
    ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
  });
}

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
   * - `ok`: a valid card payment of exactly `amount` (amount and currency both stated and equal),
   *   tied to no standing order; see judgeMoneyAnswer for every condition.
   * - `rejected`: a clean decline: `ValidPayment: false` of exactly `amount`, and no document.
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
    }, moneyEvidence);
    return this.settle(r, 'charge', p, 'payments/charge', 'findPaymentByReference');
  }

  /**
   * One monthly standing order with a card token (`/billing/recurring/charge/`); SUMIT charges the
   * first month now (`Date_Start` omitted: swagger "Defaults to the current date").
   * - `ok`: a valid card payment of exactly `amount` and exactly one standing order, named
   *   consistently by the answer and the payment; see judgeMoneyAnswer for every condition.
   * - `rejected`: a clean decline: `ValidPayment: false` of exactly `amount`, an explicit empty
   *   standing-order list, no ids on the payment and no document.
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
    }, moneyEvidence);
    return this.settle(r, 'recurring', p, 'recurring/charge', 'findRecurringByReference and findPaymentByReference');
  }

  /** The typed result of a money call's transport result, by judgeMoneyAnswer (answer.ts). */
  private settle(
    r: Awaited<ReturnType<typeof callSumit<'mutation'>>>,
    endpoint: 'charge',
    p: Purchase,
    what: string,
    lookup: string
  ): MutationResult<ChargeWithTokenValue>;
  private settle(
    r: Awaited<ReturnType<typeof callSumit<'mutation'>>>,
    endpoint: 'recurring',
    p: Purchase,
    what: string,
    lookup: string
  ): MutationResult<SubscribeWithTokenValue>;
  private settle(
    r: Awaited<ReturnType<typeof callSumit<'mutation'>>>,
    endpoint: MoneyEndpoint,
    p: Purchase,
    what: string,
    lookup: string
  ): MutationResult<ChargeWithTokenValue | SubscribeWithTokenValue> {
    if (!r.ok) return r;
    const j = judgeMoneyAnswer(r.value, endpoint, { amount: p.amount, card: p.card });
    const evidence = moneyEvidence(treeOf(r.value));
    if (j.verdict === 'unclear') return unclear(what, j.why, lookup, evidence);
    const payment = parseSumitPayment(isObject(r.value) ? r.value.Payment : undefined);
    if (!payment) return unclear(what, 'the payment could not be read', lookup, evidence);
    if (j.verdict === 'rejected') return declined(what, payment);
    const base = { payment, customerId: j.customerId, documentId: j.documentId };
    return providerOk(endpoint === 'recurring' && j.recurringItemId !== null ? { ...base, recurringItemId: j.recurringItemId } : base);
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

    const listedFrom = new Date();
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
    return providerOk(decideLookup({ complete, unreadable, listedFrom }, proven, possible));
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

    const listedFrom = new Date();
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
    return providerOk(decideLookup({ complete: true, unreadable, listedFrom }, proven, possible));
  }
}
