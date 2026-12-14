/**
 * SUMIT token payments (design D18): the card is entered on SUMIT's hosted page in
 * `Mode=TokenizeOnly`, then our server makes exactly one money call with the token.
 *
 * Every method returns a typed result and never throws for a provider failure. Field names are
 * from the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json; each request
 * names its schema.
 *
 * UNVERIFIED until the SUMIT test organization shows it (docs/sandbox-checklist.md):
 * - which parameters the tokenize return URL carries (token, expiration, `Identifier`);
 * - whether the hosted page performs 3-D Secure;
 * - the token's lifetime, and whether it can be used again (for example for renewals);
 * - whether `/billing/payments/charge/` fills `Payment.ExternalIdentifier` from any field we send;
 * - whether a declined `/billing/recurring/charge/` still creates a standing order;
 * - that a BusinessError response means nothing was applied.
 */
import {
  providerError,
  providerOk,
  type Lookup,
  type MutationErrorKind,
  type MutationResult,
  type ReadResult,
} from '@nehorai/payments';
import { SUMIT_API_BASE } from '../sumit-types.js';
import { mapPaymentStatus, mapRecurringStatus } from './status.js';
import { callSumit, type SumitTransportConfig } from './transport.js';
import type {
  BeginTokenizeParams,
  BeginTokenizeValue,
  ChargeWithTokenParams,
  FindPaymentByReferenceParams,
  SubscribeWithTokenParams,
  SubscribeWithTokenValue,
  SumitCardToken,
  SumitCustomerRef,
  SumitMoney,
  SumitRecurringItem,
  SumitTokenCurrency,
  SumitTokenCustomer,
  SumitTokenItem,
  SumitTokenPayment,
  SumitTokenPaymentsConfig,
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
const GATEWAY_CURRENCY: Record<SumitTokenCurrency, number> = { ILS: 0, USD: 1, EUR: 2 };
/** swagger `Accounting_Typed_DocumentCurrency`: ILS 0, USD 1, EUR 2. Responses carry the number or the name. */
const DOCUMENT_CURRENCY: Record<string, SumitTokenCurrency> = { '0': 'ILS', '1': 'USD', '2': 'EUR', ILS: 'ILS', USD: 'USD', EUR: 'EUR' };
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

const CURRENCIES: readonly SumitTokenCurrency[] = ['ILS', 'USD', 'EUR'];

type Invalid = { ok: false; error: { kind: 'invalid_request'; retryable: boolean; message: string } };

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const idOrNull = (v: unknown): string | null =>
  (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^\d+$/.test(v)) ? String(v) : null;
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function invalid(message: string): Invalid {
  return providerError('invalid_request', message) as Invalid;
}

function checkMoney(m: SumitMoney | undefined, what: string): string | undefined {
  if (!m || !Number.isSafeInteger(m.amountMinor) || m.amountMinor <= 0) return `${what}.amountMinor must be a positive integer`;
  if (!CURRENCIES.includes(m.currency)) return `${what}.currency must be one of ${CURRENCIES.join(', ')}`;
  return undefined;
}

function checkPurchase(p: ChargeWithTokenParams | SubscribeWithTokenParams): string | undefined {
  if (!isNonEmpty(p.reference)) return 'reference is required';
  if (!p.customer || !isNonEmpty(p.customer.externalIdentifier)) return 'customer.externalIdentifier is required';
  if (!isNonEmpty(p.customer.name)) return 'customer.name is required';
  const c = p.card;
  if (!c || !isNonEmpty(c.token)) return 'card.token is required';
  if (!Number.isInteger(c.expirationMonth) || c.expirationMonth < 1 || c.expirationMonth > 12) return 'card.expirationMonth must be 1-12';
  if (!Number.isInteger(c.expirationYear) || c.expirationYear < 2000) return 'card.expirationYear must be a four-digit year';
  if (!p.item || !isNonEmpty(p.item.name)) return 'item.name is required';
  if (typeof p.vatIncluded !== 'boolean') return 'vatIncluded must be true or false';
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

/** Minor units to SUMIT's decimal amount. The currencies here all have two decimals. */
const toMajor = (amountMinor: number) => amountMinor / 100;

/** swagger `Typed.Payment`. Returns null when it has no usable id. */
export function parseSumitPayment(raw: unknown): SumitTokenPayment | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const paymentId = idOrNull(p.ID);
  if (paymentId === null) return null;
  const amount = numOrNull(p.Amount);
  const currency = p.Currency === undefined || p.Currency === null ? undefined : DOCUMENT_CURRENCY[String(p.Currency)];
  const amountMinor = amount === null ? null : Math.round(amount * 100);
  return {
    paymentId,
    customerId: idOrNull(p.CustomerID),
    status: mapPaymentStatus(p.ValidPayment),
    amount: amountMinor !== null && currency ? { amountMinor, currency } : null,
    externalIdentifier: strOrNull(p.ExternalIdentifier),
    authNumber: strOrNull(p.AuthNumber),
    documentId: idOrNull(p.DocumentID),
    date: strOrNull(p.Date),
    providerStatus: strOrNull(p.Status),
    providerStatusDescription: strOrNull(p.StatusDescription),
  };
}

/** swagger `RecurringCustomerItem`. Returns null when it has no usable id. */
export function parseSumitRecurringItem(raw: unknown): SumitRecurringItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const recurringItemId = idOrNull(r.ID);
  if (recurringItemId === null) return null;
  return {
    recurringItemId,
    status: mapRecurringStatus(r.Status),
    providerStatus: r.Status === undefined || r.Status === null ? null : String(r.Status),
    description: strOrNull(r.Description),
    unitPrice: numOrNull(r.UnitPrice),
    quantity: numOrNull(r.Quantity),
    dateStart: strOrNull(r.Date_Start),
    dateNextBilling: strOrNull(r.Date_NextBilling),
  };
}

const sameMoney = (a: SumitMoney | null, b: SumitMoney) => !!a && a.amountMinor === b.amountMinor && a.currency === b.currency;

export class SumitTokenPayments {
  private readonly transport: SumitTransportConfig;

  constructor(config: SumitTokenPaymentsConfig) {
    if (!Number.isSafeInteger(config.companyId) || config.companyId <= 0) throw new Error('SumitTokenPayments: companyId must be a positive integer');
    if (!isNonEmpty(config.apiKey)) throw new Error('SumitTokenPayments: apiKey is required');
    const timeoutMs = config.timeoutMs ?? 60_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('SumitTokenPayments: timeoutMs must be positive');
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
    if (params.currency !== undefined && !CURRENCIES.includes(params.currency)) return invalid(`currency must be one of ${CURRENCIES.join(', ')}`);

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.BEGIN_TOKENIZE, {
      Mode: TOKENIZE_ONLY,
      Identifier: params.identifier,
      RedirectURL: params.redirectUrl,
      ...(params.currency ? { Currency: GATEWAY_CURRENCY[params.currency] } : {}),
      ...(params.merchantNumber ? { MerchantNumber: params.merchantNumber } : {}),
    });
    if (!r.ok) return r;
    const url = (r.value as { RedirectURL?: unknown } | null)?.RedirectURL;
    if (!isNonEmpty(url)) return providerError('unavailable', 'SUMIT beginredirect: Success without Data.RedirectURL');
    return providerOk({ redirectUrl: url, expiresAt: new Date(Date.now() + TOKENIZE_PAGE_TTL_MS) });
  }

  /**
   * One charge with a card token. `ok` only when SUMIT reports the payment valid.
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
      VATIncluded: params.vatIncluded,
      ...(params.description ? { DocumentDescription: params.description } : {}),
    });
    if (!r.ok) return r;
    const payment = parseSumitPayment((r.value as { Payment?: unknown } | null)?.Payment);
    return settle(payment, 'payments/charge');
  }

  /**
   * One monthly standing order with a card token; SUMIT charges the first month now
   * (`Date_Start` omitted: swagger "defaults to the current date"). `ok` only when the first
   * payment is valid and exactly one standing order was created.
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
      VATIncluded: params.vatIncluded,
    });
    if (!r.ok) return r;
    const data = (r.value ?? {}) as { Payment?: unknown; RecurringCustomerItemIDs?: unknown; CustomerID?: unknown; DocumentID?: unknown };
    const payment = parseSumitPayment(data.Payment);
    const ids = Array.isArray(data.RecurringCustomerItemIDs) ? data.RecurringCustomerItemIDs.map(idOrNull) : null;
    const created = ids?.filter((x): x is string => x !== null) ?? [];
    const malformedIds = ids === null ? data.RecurringCustomerItemIDs !== undefined && data.RecurringCustomerItemIDs !== null : created.length !== ids.length;

    if (payment?.status === 'failed' && created.length === 0 && !malformedIds) {
      return providerError('rejected', `SUMIT recurring/charge: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
        ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
      });
    }
    if (payment?.status !== 'succeeded' || created.length !== 1 || malformedIds) {
      return providerError(
        'unknown_outcome',
        `SUMIT recurring/charge: unclear result (payment ${payment?.status ?? 'missing'}, ${created.length} standing order(s)${malformedIds ? ', malformed ids' : ''}); reconcile with findRecurringByReference`
      );
    }
    return providerOk({
      recurringItemId: created[0],
      payment,
      customerId: idOrNull(data.CustomerID) ?? payment.customerId,
      documentId: idOrNull(data.DocumentID) ?? payment.documentId,
    });
  }

  /**
   * Find the payment our reference made, by listing payments in a window
   * (`/billing/payments/list/`, all pages up to `maxPages`).
   *
   * - `found`: exactly one payment carries our reference as its `ExternalIdentifier`.
   * - `proven_absent`: the listing was complete and holds no payment with our reference and no
   *   unreferenced payment that matches `binding`. It shows what SUMIT lists now; SUMIT
   *   documents no visibility bound (rule N2).
   * - `unknown`: anything else, with the possible matches as candidates. UNVERIFIED whether
   *   payments/charge fills `ExternalIdentifier`; until it is shown, a lost charge appears here as
   *   an unreferenced candidate, never as absent.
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
    }
    const maxPages = params.maxPages ?? 20;
    if (!Number.isInteger(maxPages) || maxPages < 1) return invalid('maxPages must be a positive integer');

    const all: SumitTokenPayment[] = [];
    let complete = false;
    let unparsed = 0;
    for (let page = 0; page < maxPages; page++) {
      const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.PAYMENTS_LIST, {
        Date_From: params.from.toISOString(),
        Date_To: params.to.toISOString(),
        StartIndex: page * LIST_PAGE_SIZE,
      });
      if (!r.ok) return r;
      const data = (r.value ?? {}) as { Payments?: unknown; HasNextPage?: unknown };
      if (!Array.isArray(data.Payments)) return providerError('unavailable', 'SUMIT payments/list: Success without Data.Payments');
      for (const raw of data.Payments) {
        const p = parseSumitPayment(raw);
        if (p) all.push(p);
        else unparsed++;
      }
      if (data.HasNextPage === false) {
        complete = true;
        break;
      }
      if (data.HasNextPage !== true) break; // missing or malformed: completeness unproven
    }
    return providerOk(matchPayment(reference, all, complete && unparsed === 0, params.binding, unparsed));
  }

  /**
   * Find the standing order our reference created, among the customer's items
   * (`/billing/recurring/listforcustomer/` with `IncludeInactive`). The response is one page.
   *
   * - `found`: exactly one item carries our reference as its Description.
   * - `proven_absent`: none does, and no item without a description exists.
   * - `unknown`: several match, or items without a description may be ours.
   * UNVERIFIED: whether canceled items are listed with `IncludeInactive` (a live check without it
   * showed them dropped); whether a customer that does not exist is a BusinessError (`rejected`).
   */
  async findRecurringByReference(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitRecurringItem>>> {
    if (!isNonEmpty(reference)) return invalid('reference is required');
    const customerBodyRef =
      'id' in customer
        ? /^\d+$/.test(customer.id)
          ? { ID: Number(customer.id) }
          : undefined
        : isNonEmpty(customer.externalIdentifier)
          ? { ExternalIdentifier: customer.externalIdentifier, SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER }
          : undefined;
    if (!customerBodyRef) return invalid('customer needs a numeric id or an externalIdentifier');

    const r = await callSumit(this.transport, 'read', SUMIT_TOKEN_ENDPOINTS.RECURRING_LIST, {
      Customer: customerBodyRef,
      IncludeInactive: true,
    });
    if (!r.ok) return r;
    const rows = (r.value as { RecurringItems?: unknown } | null)?.RecurringItems;
    if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT recurring/listforcustomer: Success without Data.RecurringItems');
    const items = rows.map(parseSumitRecurringItem);
    const parsed = items.filter((x): x is SumitRecurringItem => x !== null);
    const mine = parsed.filter((i) => i.description === reference);
    if (mine.length === 1) return providerOk({ status: 'found', value: mine[0] });
    if (mine.length > 1) return providerOk({ status: 'unknown', reason: `${mine.length} standing orders carry this reference`, candidates: mine });
    const undescribed = parsed.filter((i) => i.description === null);
    if (parsed.length !== items.length) {
      return providerOk({ status: 'unknown', reason: `${items.length - parsed.length} item(s) could not be read`, candidates: undescribed });
    }
    if (undescribed.length > 0) return providerOk({ status: 'unknown', reason: 'items without a description may be ours', candidates: undescribed });
    return providerOk({ status: 'proven_absent' });
  }
}

/** A charge response as a typed result. */
function settle(payment: SumitTokenPayment | null, what: string): MutationResult<SumitTokenPayment> {
  if (!payment) return providerError('unknown_outcome', `SUMIT ${what}: Success without a readable Data.Payment; reconcile with findPaymentByReference`);
  if (payment.status === 'succeeded') return providerOk(payment);
  if (payment.status === 'failed') {
    return providerError<MutationErrorKind>('rejected', `SUMIT ${what}: declined${payment.providerStatusDescription ? `: ${payment.providerStatusDescription}` : ''}`, {
      ...(payment.providerStatus ? { providerCode: payment.providerStatus } : {}),
    });
  }
  return providerError('unknown_outcome', `SUMIT ${what}: payment ${payment.paymentId} has no ValidPayment; reconcile with findPaymentByReference`);
}

/** The lookup rules of findPaymentByReference, free of I/O. */
export function matchPayment(
  reference: string,
  payments: SumitTokenPayment[],
  complete: boolean,
  binding: FindPaymentByReferenceParams['binding'],
  unparsed = 0
): Lookup<SumitTokenPayment> {
  const mine = payments.filter((p) => p.externalIdentifier === reference);
  if (mine.length === 1) return { status: 'found', value: mine[0] };
  if (mine.length > 1) return { status: 'unknown', reason: `${mine.length} payments carry this reference`, candidates: mine };
  const candidates = payments.filter(
    (p) =>
      p.externalIdentifier === null &&
      (!binding || ((p.amount === null || sameMoney(p.amount, binding.amount)) && (!binding.customerId || p.customerId === null || p.customerId === binding.customerId)))
  );
  if (candidates.length > 0) return { status: 'unknown', reason: 'unreferenced payments may be ours', candidates };
  if (!complete) {
    return { status: 'unknown', reason: unparsed > 0 ? `${unparsed} payment(s) could not be read` : 'the listing is incomplete', candidates: [] };
  }
  return { status: 'proven_absent' };
}

