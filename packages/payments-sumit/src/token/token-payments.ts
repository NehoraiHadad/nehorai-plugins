/**
 * SUMIT token payments (design D18): the card is entered on SUMIT's hosted page in
 * `Mode=TokenizeOnly`, then our server makes exactly one money call with the token.
 *
 * Every method returns a typed result and never throws for a provider failure. Field names are
 * from the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json; each request
 * names its schema.
 *
 * A money call is `ok` only when SUMIT clearly reports the expected result: a valid payment of
 * exactly the amount and currency we asked for (and, for a subscription, exactly one standing
 * order). Anything else that may have moved money is `unknown_outcome`, resolved by the lookups.
 *
 * UNVERIFIED until the SUMIT test organization shows it (docs/sandbox-checklist.md):
 * - which parameters the tokenize return URL carries (token, expiration, `Identifier`);
 * - whether the hosted page performs 3-D Secure;
 * - the token's lifetime, and whether it can be used again (for example for renewals);
 * - whether `/billing/payments/charge/` fills `Payment.ExternalIdentifier` from any field we send;
 * - whether a declined `/billing/recurring/charge/` still creates a standing order;
 * - that a BusinessError without Data means nothing was applied;
 * - that `Payment.Amount` is the amount charged (VAT included).
 */
import {
  providerError,
  providerOk,
  type Lookup,
  type MutationResult,
  type ReadResult,
} from '@nehorai/payments';
import { SUMIT_API_BASE } from '../sumit-types.js';
import { mapPaymentStatus, mapRecurringStatus } from './status.js';
import { callSumit, type SumitTransportConfig } from './transport.js';
import {
  SUMIT_MAX_AMOUNT_MINOR,
  type BeginTokenizeParams,
  type BeginTokenizeValue,
  type ChargeWithTokenParams,
  type FindPaymentByReferenceParams,
  type SubscribeWithTokenParams,
  type SubscribeWithTokenValue,
  type SumitCardToken,
  type SumitCustomerRef,
  type SumitMoney,
  type SumitTokenCurrency,
  type SumitTokenCustomer,
  type SumitTokenItem,
  type SumitTokenPayment,
  type SumitTokenPaymentsConfig,
  type SumitTokenRecurringItem,
} from './types.js';

export const SUMIT_TOKEN_ENDPOINTS = {
  /** swagger `CreditGuy_Gateway_BeginRedirect_Request` → Data.RedirectURL */
  BEGIN_TOKENIZE: '/creditguy/gateway/beginredirect/',
  /** swagger `Billing_Payments_Charge_Request` → Data.Payment */
  CHARGE: '/billing/payments/charge/',
  /** swagger `Billing_Recurring_Charge_Request` → Data.Payment, Data.RecurringCustomerItemIDs */
  RECURRING_CHARGE: '/billing/recurring/charge/',
  /** swagger `Billing_Payments_List_Request` → Data.Payments, Data.HasNextPage */
  PAYMENTS_LIST: '/billing/payments/list/',
  /** swagger `Billing_Recurring_ListForCustomer_Request` → Data.RecurringItems */
  RECURRING_LIST: '/billing/recurring/listforcustomer/',
} as const;

/** swagger `OfficeGuy.Apps.CreditGuy.Typed.ExternalTokenizeMode`. */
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
/** swagger `Billing_Payments_List_Request.StartIndex`: pages are 1000 rows. */
const LIST_PAGE_SIZE = 1000;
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

function invalid(message: string) {
  return providerError('invalid_request', message);
}

function checkMoney(m: SumitMoney | undefined, what: string): string | undefined {
  if (!m || !Number.isSafeInteger(m.amountMinor) || m.amountMinor <= 0 || m.amountMinor > SUMIT_MAX_AMOUNT_MINOR) {
    return `${what}.amountMinor must be an integer from 1 to ${SUMIT_MAX_AMOUNT_MINOR}`;
  }
  if (!GATEWAY_CURRENCY.has(m.currency)) return `${what}.currency must be one of ${[...GATEWAY_CURRENCY.keys()].join(', ')}`;
  if (Math.round((m.amountMinor / 100) * 100) !== m.amountMinor) return `${what}.amountMinor does not convert exactly to a decimal amount`;
  return undefined;
}

function checkPurchase(p: ChargeWithTokenParams | SubscribeWithTokenParams): string | undefined {
  if (!isNonEmpty(p.reference)) return 'reference is required';
  if (!p.customer || !isNonEmpty(p.customer.externalIdentifier)) return 'customer.externalIdentifier is required';
  if (!isNonEmpty(p.customer.name)) return 'customer.name is required';
  const c = p.card;
  if (!c || !isNonEmpty(c.token)) return 'card.token is required';
  if (!Number.isInteger(c.expirationMonth) || c.expirationMonth < 1 || c.expirationMonth > 12) return 'card.expirationMonth must be 1-12';
  if (!Number.isInteger(c.expirationYear) || c.expirationYear < 2000 || c.expirationYear > 2100) return 'card.expirationYear must be a four-digit year';
  if (!p.item || !isNonEmpty(p.item.name)) return 'item.name is required';
  if (p.item.id !== undefined && !isPositiveSafeInt(p.item.id)) return 'item.id must be a positive integer';
  return checkMoney(p.amount, 'amount');
}

/** swagger `Accounting_Typed_Customer`, matched by our id. */
function customerBody(c: SumitTokenCustomer) {
  return {
    ExternalIdentifier: c.externalIdentifier,
    SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER,
    Name: c.name,
    ...(c.email ? { EmailAddress: c.email } : {}),
    ...(c.phone ? { Phone: c.phone } : {}),
  };
}

/** swagger `Typed.PaymentMethod`. */
function cardBody(c: SumitCardToken) {
  return {
    Type: PAYMENT_METHOD_CREDIT_CARD,
    CreditCard_Token: c.token,
    CreditCard_ExpirationMonth: c.expirationMonth,
    CreditCard_ExpirationYear: c.expirationYear,
    ...(c.citizenId ? { CreditCard_CitizenID: c.citizenId } : {}),
    ...(c.cvv ? { CreditCard_CVV: c.cvv } : {}),
  };
}

/** swagger `IncomeItem` / `RecurringItem` (the `Item` of a line). */
function itemBody(i: SumitTokenItem) {
  return { Name: i.name, ...(i.id !== undefined ? { ID: i.id } : {}) };
}

/**
 * Minor units to SUMIT's decimal amount. The currencies here have two decimals; checkMoney has
 * already refused any amount whose decimal does not convert back exactly.
 */
const toMajor = (amountMinor: number): number => amountMinor / 100;

/** SUMIT's decimal amount to minor units, only when it is an exact positive amount in cents. */
function toMinorOrNull(v: unknown): number | null {
  const amount = numOrNull(v);
  if (amount === null || amount <= 0) return null;
  const minor = Math.round(amount * 100);
  if (minor > SUMIT_MAX_AMOUNT_MINOR || Math.abs(amount * 100 - minor) > 1e-6) return null;
  return minor;
}

function idsOrNull(v: unknown): { ids: string[]; malformed: boolean } | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) return { ids: [], malformed: true };
  const ids = v.map(idOrNull);
  return { ids: ids.filter((x): x is string => x !== null), malformed: ids.includes(null) };
}

/** swagger `Typed.Payment`. Returns null when it has no usable id. */
export function parseSumitPayment(raw: unknown): SumitTokenPayment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const paymentId = idOrNull(p.ID);
  if (paymentId === null) return null;
  const amountMinor = toMinorOrNull(p.Amount);
  const currency = DOCUMENT_CURRENCY.get(p.Currency);
  const recurring = idsOrNull(p.RecurringCustomerItemIDs);
  return {
    paymentId,
    customerId: idOrNull(p.CustomerID),
    status: mapPaymentStatus(p.ValidPayment),
    amount: amountMinor !== null && currency ? { amountMinor, currency } : null,
    externalIdentifier: strOrNull(p.ExternalIdentifier),
    authNumber: strOrNull(p.AuthNumber),
    documentId: idOrNull(p.DocumentID),
    date: strOrNull(p.Date),
    recurringItemIds: recurring === null ? null : recurring.malformed ? 'unreadable' : recurring.ids,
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

function customerRefBody(customer: SumitCustomerRef): Record<string, unknown> | undefined {
  if ('id' in customer) {
    const id = idOrNull(customer.id);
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
    if (!isNonEmpty(params.identifier)) return invalid('identifier is required');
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
    const url = r.value && typeof r.value === 'object' ? (r.value as { RedirectURL?: unknown }).RedirectURL : undefined;
    if (!isNonEmpty(url)) return providerError('unavailable', 'SUMIT beginredirect: Success without Data.RedirectURL');
    return providerOk({ redirectUrl: url, expiresAt: new Date(Date.now() + TOKENIZE_PAGE_TTL_MS) });
  }

  /**
   * One charge with a card token. `ok` only for a valid payment of exactly `amount`.
   * A declined card is `rejected`; anything not clearly answered is `unknown_outcome`, to be
   * resolved with findPaymentByReference and never by charging again.
   */
  async chargeWithToken(params: ChargeWithTokenParams): Promise<MutationResult<SumitTokenPayment>> {
    const bad = checkPurchase(params);
    if (bad) return invalid(bad);

    const r = await callSumit(this.transport, 'mutation', SUMIT_TOKEN_ENDPOINTS.CHARGE, {
      Customer: customerBody(params.customer),
      PaymentMethod: cardBody(params.card),
      // swagger `ChargeItem`: UnitPrice (required) is the amount; Item.Price is only the catalog price.
      Items: [
        {
          Item: itemBody(params.item),
          Quantity: 1,
          UnitPrice: toMajor(params.amount.amountMinor),
          Currency: params.amount.currency,
          Description: params.reference,
        },
      ],
      // The amount is the final amount charged; SUMIT's own default is false (VAT added on top).
      VATIncluded: true,
      ...(params.description ? { DocumentDescription: params.description } : {}),
    });
    if (!r.ok) return r;
    const data = r.value && typeof r.value === 'object' ? (r.value as { Payment?: unknown }) : {};
    const payment = parseSumitPayment(data.Payment);
    const what = 'payments/charge';
    if (!payment) return providerError('unknown_outcome', `SUMIT ${what}: Success without a readable Data.Payment; reconcile with findPaymentByReference`);
    if (payment.status === 'failed') return declined(what, payment);
    if (payment.status !== 'succeeded') {
      return providerError('unknown_outcome', `SUMIT ${what}: payment ${payment.paymentId} has no ValidPayment; reconcile with findPaymentByReference`);
    }
    if (!sameMoney(payment.amount, params.amount)) {
      return providerError('unknown_outcome', `SUMIT ${what}: payment ${payment.paymentId} is valid but its amount (${describe(payment.amount)}) is not the ${describe(params.amount)} requested`);
    }
    return providerOk(payment);
  }

  /**
   * One monthly standing order with a card token; SUMIT charges the first month now
   * (`Date_Start` omitted: swagger "defaults to the current date"). `ok` only when the first
   * payment is valid, of exactly `amount`, and exactly one standing order was created.
   * `rejected` only when SUMIT declined the payment and says, with an empty list, that it
   * created no standing order.
   */
  async subscribeWithToken(params: SubscribeWithTokenParams): Promise<MutationResult<SubscribeWithTokenValue>> {
    const bad = checkPurchase(params);
    if (bad) return invalid(bad);

    const r = await callSumit(this.transport, 'mutation', SUMIT_TOKEN_ENDPOINTS.RECURRING_CHARGE, {
      Customer: customerBody(params.customer),
      PaymentMethod: cardBody(params.card),
      // swagger `ChargeRecurringItem`: the price is the sibling UnitPrice (not Item.Price);
      // Recurrence 0 = continuous; Description is the "Recurring record description".
      Items: [
        {
          Item: itemBody(params.item),
          Quantity: 1,
          UnitPrice: toMajor(params.amount.amountMinor),
          Currency: params.amount.currency,
          Duration_Months: 1,
          Recurrence: 0,
          Description: params.reference,
        },
      ],
      VATIncluded: true,
    });
    if (!r.ok) return r;
    const data = (r.value && typeof r.value === 'object' ? r.value : {}) as {
      Payment?: unknown;
      RecurringCustomerItemIDs?: unknown;
      CustomerID?: unknown;
      DocumentID?: unknown;
    };
    const what = 'recurring/charge';
    const payment = parseSumitPayment(data.Payment);
    const created = idsOrNull(data.RecurringCustomerItemIDs);
    const fromPayment = payment?.recurringItemIds ?? null;

    const provenNone =
      created !== null && !created.malformed && created.ids.length === 0 && (fromPayment === null || (fromPayment !== 'unreadable' && fromPayment.length === 0));
    if (payment?.status === 'failed' && provenNone) return declined(what, payment);

    const one = created !== null && !created.malformed && created.ids.length === 1 ? created.ids[0] : null;
    const consistent =
      one !== null && (fromPayment === null || (fromPayment !== 'unreadable' && fromPayment.length === 1 && fromPayment[0] === one));
    if (payment?.status !== 'succeeded' || !consistent || !sameMoney(payment.amount, params.amount)) {
      return providerError(
        'unknown_outcome',
        `SUMIT ${what}: unclear result (payment ${payment ? `${payment.status}, ${describe(payment.amount)}` : 'missing'}; ` +
          `standing orders ${created === null ? 'missing' : `${created.ids.length}${created.malformed ? ' + malformed' : ''}`}); reconcile with findRecurringByReference`
      );
    }
    return providerOk({
      recurringItemId: one as string,
      payment,
      customerId: idOrNull(data.CustomerID) ?? payment.customerId,
      documentId: idOrNull(data.DocumentID) ?? payment.documentId,
    });
  }

  /**
   * Find the payment our reference made, by listing payments in a window
   * (`/billing/payments/list/`, all pages up to `maxPages`).
   *
   * - `found`: the listing is complete and readable, exactly one payment carries our reference as
   *   its `ExternalIdentifier`, and it matches `binding`.
   * - `proven_absent`: the listing is complete and readable, and no payment carries our reference
   *   or matches `binding`. It shows what SUMIT lists now; SUMIT documents no visibility bound
   *   (rule N2).
   * - `unknown`: anything else, with the possible matches as candidates. Every payment that
   *   matches `binding` is a candidate whatever its `ExternalIdentifier`: we never send that
   *   field, and it is UNVERIFIED what SUMIT fills it with.
   */
  async findPaymentByReference(
    reference: string,
    params: FindPaymentByReferenceParams
  ): Promise<ReadResult<Lookup<SumitTokenPayment>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    if (!(params.from instanceof Date) || !(params.to instanceof Date) || Number.isNaN(+params.from) || Number.isNaN(+params.to) || +params.from > +params.to) {
      return invalid('from and to must be valid dates with from <= to');
    }
    if (params.binding) {
      const bad = checkMoney(params.binding.amount, 'binding.amount');
      if (bad) return invalid(bad);
      if (params.binding.customerId !== undefined && idOrNull(params.binding.customerId) === null) {
        return invalid('binding.customerId must be a positive integer');
      }
    }
    const maxPages = params.maxPages ?? 20;
    if (!Number.isInteger(maxPages) || maxPages < 1) return invalid('maxPages must be a positive integer');

    const all: SumitTokenPayment[] = [];
    let complete = false;
    let unreadable = 0;
    for (let page = 0; page < maxPages; page++) {
      const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.PAYMENTS_LIST, {
        Date_From: params.from.toISOString(),
        Date_To: params.to.toISOString(),
        StartIndex: page * LIST_PAGE_SIZE,
      });
      if (!r.ok) return r;
      const rows = r.value && typeof r.value === 'object' ? (r.value as { Payments?: unknown }).Payments : undefined;
      if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT payments/list: Success without Data.Payments');
      for (const raw of rows) {
        const p = parseSumitPayment(raw);
        if (p) all.push(p);
        else unreadable++;
      }
      const hasNext = (r.value as { HasNextPage?: unknown }).HasNextPage;
      if (hasNext === false) {
        complete = true;
        break;
      }
      if (hasNext !== true) break; // missing or malformed: completeness unproven
    }
    return providerOk(matchPayment(reference, all, { complete, unreadable }, params.binding));
  }

  /**
   * Find the standing order our reference created, among the customer's items
   * (`/billing/recurring/listforcustomer/` with `IncludeInactive`). The response is one page.
   *
   * - `found`: exactly one item carries our reference as its Description, and every item could
   *   be read.
   * - `proven_absent`: none does, and every item could be read and has a description.
   * - `unknown`: several match, an item could not be read, or items without a description may
   *   be ours.
   * UNVERIFIED: whether canceled items are listed with `IncludeInactive` (a live check without it
   * showed them dropped); whether a customer that does not exist is a BusinessError (`rejected`).
   */
  async findRecurringByReference(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitTokenRecurringItem>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    const customerBodyRef = customer ? customerRefBody(customer) : undefined;
    if (!customerBodyRef) return invalid('customer needs a positive integer id or an externalIdentifier');

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.RECURRING_LIST, {
      Customer: customerBodyRef,
      IncludeInactive: true,
    });
    if (!r.ok) return r;
    const rows = r.value && typeof r.value === 'object' ? (r.value as { RecurringItems?: unknown }).RecurringItems : undefined;
    if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT recurring/listforcustomer: Success without Data.RecurringItems');
    const items = rows.map(parseSumitRecurringItem);
    const parsed = items.filter((x): x is SumitTokenRecurringItem => x !== null);
    const unreadable = items.length - parsed.length;
    const mine = parsed.filter((i) => i.description === reference);
    const undescribed = parsed.filter((i) => i.description === null);
    if (mine.length > 1) return providerOk({ status: 'unknown', reason: `${mine.length} standing orders carry this reference`, candidates: mine });
    if (unreadable > 0) return providerOk({ status: 'unknown', reason: `${unreadable} item(s) could not be read`, candidates: [...mine, ...undescribed] });
    if (mine.length === 1) return providerOk({ status: 'found', value: mine[0] });
    if (undescribed.length > 0) return providerOk({ status: 'unknown', reason: 'items without a description may be ours', candidates: undescribed });
    return providerOk({ status: 'proven_absent' });
  }
}

function describe(m: SumitMoney | null): string {
  return m ? `${m.amountMinor} ${m.currency} minor units` : 'missing or unreadable';
}

function declined(what: string, payment: SumitTokenPayment) {
  return providerError('rejected', `SUMIT ${what}: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
    ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
  });
}

/** The lookup rules of findPaymentByReference, free of I/O. */
export function matchPayment(
  reference: string,
  payments: SumitTokenPayment[],
  listing: { complete: boolean; unreadable: number },
  binding: FindPaymentByReferenceParams['binding']
): Lookup<SumitTokenPayment> {
  const matchesBinding = (p: SumitTokenPayment) =>
    !binding ||
    ((p.amount === null || sameMoney(p.amount, binding.amount)) &&
      (binding.customerId === undefined || p.customerId === null || p.customerId === binding.customerId));
  const mine = payments.filter((p) => p.externalIdentifier === reference);
  const others = payments.filter((p) => p.externalIdentifier !== reference && matchesBinding(p));
  const proven = listing.complete && listing.unreadable === 0;

  if (mine.length > 1) return { status: 'unknown', reason: `${mine.length} payments carry this reference`, candidates: mine };
  if (mine.length === 1) {
    if (!proven) return { status: 'unknown', reason: 'the listing is incomplete or has unreadable rows', candidates: mine };
    if (!matchesBinding(mine[0])) return { status: 'unknown', reason: 'the referenced payment does not match the binding', candidates: mine };
    return { status: 'found', value: mine[0] };
  }
  if (others.length > 0) return { status: 'unknown', reason: 'payments without our reference may be ours', candidates: others };
  if (!proven) {
    return {
      status: 'unknown',
      reason: listing.unreadable > 0 ? `${listing.unreadable} payment(s) could not be read` : 'the listing is incomplete',
      candidates: [],
    };
  }
  return { status: 'proven_absent' };
}
