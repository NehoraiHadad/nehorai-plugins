/**
 * SUMIT billing (design D18 option B, docs/billing-flow-design.md): the buyer pays on SUMIT's
 * hosted billing page; our server confirms by reading the payment, and bills a subscription on
 * the card that payment saved, pinned by its id.
 *
 * Every method returns a typed result and never throws for a provider failure. Field names are
 * from the swagger published on 2026-12-14; each request names its schema. Inputs are copied
 * value by value before the first `await`, and the copy is what is checked, sent and judged
 * against.
 *
 * UNVERIFIED until the SUMIT test organization shows it (docs/sandbox-checklist.md): what
 * `recurring/charge` answers for a later `Date_Start`; that a pinned `PaymentMethod.ID` is the
 * card charged; the paging of `/billing/payments/list/`.
 */
import { providerError, providerOk, type Lookup, type MutationResult, type ReadResult } from '@nehorai/payments';
import { SUMIT_API_BASE } from '../sumit-types.js';
import { attemptsToRead, classifyCheckoutPayments, isOtherReference, isWellFormedReference, withWholePayment } from './checkout.js';
import { answerEvidence } from './evidence.js';
import { JsonObject, field, unknownKeys, type JsonTree } from './json.js';
import { snapshot } from './plain.js';
import { withoutSecret } from './secret.js';
import { partialRenewal, readPayment } from './payment.js';
import { CURRENCY_CODE, datedWithin, readId } from './read.js';
import { judgeRecurringCharge, readRecurringItem } from './recurring.js';
import { RawAmount, RawId, callSumit, type SumitTransportConfig } from './transport.js';
import {
  SUMIT_MAX_AMOUNT_MINOR,
  type AccountPayments,
  type BeginCheckoutParams,
  type BeginCheckoutValue,
  type CheckoutPayments,
  type ListWindow,
  type SubscribeOnSavedMethodParams,
  type SubscribeOnSavedMethodValue,
  type SumitBillingConfig,
  type SumitCheckoutReturn,
  type SumitCurrency,
  type SumitCustomerRef,
  type SumitMoney,
  type SumitBillingPayment,
  type SumitStandingOrder,
  type SumitStandingOrders,
} from './types.js';

export const SUMIT_BILLING_ENDPOINTS = Object.freeze({
  /** swagger `Payments_BeginRedirect_Request` → Data.RedirectURL */
  BEGIN_CHECKOUT: '/billing/payments/beginredirect/',
  /** swagger `Payments_Get_Request` → Data.Payment */
  GET_PAYMENT: '/billing/payments/get/',
  /** swagger `Payments_List_Request` → Data.Payments, Data.HasNextPage (pages of 1000) */
  LIST_PAYMENTS: '/billing/payments/list/',
  /** swagger `Recurring_Charge_Request` → Data.Payment, RecurringCustomerItemIDs, CustomerID, DocumentID, DocumentDownloadURL */
  RECURRING_CHARGE: '/billing/recurring/charge/',
  /** swagger `Recurring_Cancel_Request` → Data (no fields) */
  RECURRING_CANCEL: '/billing/recurring/cancel/',
  /** swagger `Recurring_ListForCustomer_Request` → Data.RecurringItems */
  RECURRING_LIST: '/billing/recurring/listforcustomer/',
} as const);

/** swagger `Accounting_Typed_CustomerSearchMode.ExternalIdentifier`. */
const SEARCH_BY_EXTERNAL_IDENTIFIER = 2;
/** AbortSignal.timeout accepts at most a 32-bit millisecond count. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const MAX_LINES = 100;
const MAX_QUANTITY = 1_000_000;
/** swagger payments/list: "Add 1000 to StartIndex to request the next page". */
const PAGE_ROWS = 1000;

/** A payments/list Data: exactly { Payments: [...], HasNextPage: boolean }, or null. */
function listPage(data: JsonTree | undefined): { rows: JsonTree[]; next: boolean } | null {
  if (!(data instanceof JsonObject) || unknownKeys(data, ['Payments', 'HasNextPage']).length > 0) return null;
  const rows = field(data, 'Payments');
  const next = field(data, 'HasNextPage');
  return Array.isArray(rows) && typeof next === 'boolean' ? { rows, next } : null;
}

const invalid = (message: string) => providerError('invalid_request', message);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= 1000;
const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isId = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9_223_372_036_854_775_807n;
/** Our return URL: https, or http on this machine (development). */
function returnUrl(v: unknown): string | null {
  const u = parseUrl(v);
  return u && (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) ? u.href : null;
}

/** The page SUMIT hosts: https only. */
function providerPageUrl(v: unknown): string | null {
  const u = parseUrl(v);
  return u && u.protocol === 'https:' ? u.href : null;
}

function parseUrl(v: unknown): URL | null {
  if (typeof v !== 'string') return null;
  try {
    return new URL(v);
  } catch {
    return null;
  }
}

/** A real Date's own time (not an overridable getTime), or null. */
function timeOf(d: unknown): number | null {
  try {
    const t = Date.prototype.getTime.call(d);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** Today's calendar day in UTC and in Israel (SUMIT's time zone), the later of the two. */
function latestToday(now: Date): string {
  const utc = now.toISOString().slice(0, 10);
  const israel = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return israel > utc ? israel : utc;
}

function snapshotMoney(m: unknown): SumitMoney | string {
  if (!m || typeof m !== 'object') return 'amount is required';
  const { amountMinor, currency } = m as SumitMoney;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > SUMIT_MAX_AMOUNT_MINOR) {
    return `amount.amountMinor must be an integer from 1 to ${SUMIT_MAX_AMOUNT_MINOR}`;
  }
  if (!CURRENCY_CODE.has(currency)) return `currency must be one of ${[...CURRENCY_CODE.keys()].join(', ')}`;
  return { amountMinor, currency };
}

function customerBody(c: unknown): Record<string, unknown> | string {
  if (!c || typeof c !== 'object') return 'customer is required';
  const { externalIdentifier, name, email, phone } = c as Record<string, unknown>;
  if (!isText(externalIdentifier)) return 'customer.externalIdentifier is required';
  if (!isText(name)) return 'customer.name is required';
  return {
    ExternalIdentifier: externalIdentifier,
    SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER,
    Name: name,
    ...(isText(email) ? { EmailAddress: email } : {}),
    ...(isText(phone) ? { Phone: phone } : {}),
  };
}

function customerRefBody(customer: unknown): Record<string, unknown> | undefined {
  if (!customer || typeof customer !== 'object') return undefined;
  const { id, externalIdentifier } = customer as { id?: unknown; externalIdentifier?: unknown };
  if (id !== undefined) return isId(id) ? { ID: new RawId(id) } : undefined;
  return isText(externalIdentifier) ? { ExternalIdentifier: externalIdentifier, SearchMode: SEARCH_BY_EXTERNAL_IDENTIFIER } : undefined;
}

/** `YYYY-MM-DD`, a real calendar day. */
function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const lostAnswer = (what: string, why: string, lookup: string, evidence: Record<string, string>) =>
  providerError('unknown_outcome', `SUMIT ${what}: ${why}; reconcile with ${lookup}`, { evidence });

export class SumitBilling {
  private readonly transport: SumitTransportConfig;

  constructor(config: SumitBillingConfig) {
    if (!isPositiveSafeInt(config.companyId)) throw new Error('SumitBilling: companyId must be a positive integer');
    if (!isText(config.apiKey)) throw new Error('SumitBilling: apiKey is required');
    const timeoutMs = config.timeoutMs ?? 60_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`SumitBilling: timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
    }
    const f = config.fetch ?? globalThis.fetch;
    if (typeof f !== 'function') throw new Error('SumitBilling: no fetch available');
    this.transport = { companyId: config.companyId, apiKey: config.apiKey, baseUrl: (config.baseUrl ?? SUMIT_API_BASE).replace(/\/+$/, ''), timeoutMs, fetch: f };
  }

  private async beginCheckoutUnsafe(params: BeginCheckoutParams): Promise<ReadResult<BeginCheckoutValue>> {
    if (!params || typeof params !== 'object') return invalid('the checkout is required');
    const { reference, customer, items, currency, redirectUrl, cancelUrl, expirationHours, saveCard, documentDescription } = params;
    if (!isWellFormedReference(reference)) return invalid('reference must be 1 to 1000 characters, with no surrounding spaces or control characters');
    const Customer = customerBody(customer);
    if (typeof Customer === 'string') return invalid(Customer);
    if (!CURRENCY_CODE.has(currency)) return invalid(`currency must be one of ${[...CURRENCY_CODE.keys()].join(', ')}`);
    const redirect = returnUrl(redirectUrl);
    if (!redirect) return invalid('redirectUrl must be an https URL');
    const cancel = cancelUrl === undefined ? undefined : returnUrl(cancelUrl);
    if (cancel === null) return invalid('cancelUrl must be an https URL');
    if (!Number.isInteger(expirationHours) || expirationHours < 1 || expirationHours > 240) return invalid('expirationHours must be 1 to 240 (swagger)');
    if (typeof saveCard !== 'boolean') return invalid('saveCard must be true or false');
    // A plain copy (see snapshot): the copy is what is checked, sent and reported, so the total
    // reported is the total asked for; a Proxy or anything not plain data is refused.
    const copied: unknown = Array.isArray(items) ? snapshot(items) : null;
    if (!Array.isArray(copied)) return invalid(`items must be a plain list of 1 to ${MAX_LINES} lines`);
    if (copied.length === 0 || copied.length > MAX_LINES) return invalid(`items must have 1 to ${MAX_LINES} lines`);
    const lines: Array<{ name: string; id?: number; unit: number; quantity: number }> = [];
    let total = 0;
    for (const raw of copied) {
      const line = raw as BeginCheckoutParams['items'][number];
      if (!line || typeof line !== 'object') return invalid('each item needs a name and a price');
      const { name, id, unitAmountMinor, quantity = 1 } = line;
      if (!isText(name)) return invalid('item.name is required');
      if (id !== undefined && !isPositiveSafeInt(id)) return invalid('item.id must be a positive integer');
      if (!Number.isSafeInteger(unitAmountMinor) || unitAmountMinor <= 0) return invalid('item.unitAmountMinor must be a positive integer');
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return invalid(`item.quantity must be 1 to ${MAX_QUANTITY}`);
      total += unitAmountMinor * quantity;
      if (total > SUMIT_MAX_AMOUNT_MINOR) return invalid(`the total must be at most ${SUMIT_MAX_AMOUNT_MINOR} minor units`);
      lines.push({ name, ...(id !== undefined ? { id } : {}), unit: unitAmountMinor, quantity });
    }

    const r = await callSumit(this.transport, 'read', SUMIT_BILLING_ENDPOINTS.BEGIN_CHECKOUT, {
      Customer,
      // swagger `ChargeItem`: UnitPrice is required and is the price; the line's description carries our reference.
      Items: lines.map((l) => ({
        Item: { Name: l.name, ...(l.id !== undefined ? { ID: l.id } : {}) },
        Quantity: l.quantity,
        UnitPrice: new RawAmount(l.unit),
        Currency: CURRENCY_CODE.get(currency),
        Description: reference,
      })),
      // The prices are final; SUMIT's own default is false (VAT added on top).
      VATIncluded: true,
      RedirectURL: redirect,
      ...(cancel ? { CancelRedirectURL: cancel } : {}),
      ExternalIdentifier: reference,
      ExpirationHours: expirationHours,
      MaximumPayments: 1,
      PreventSavingPaymentMethod: !saveCard,
      ...(isText(documentDescription) ? { DocumentDescription: documentDescription } : {}),
    });
    const answeredAt = Date.now();
    if (!r.ok) return r;
    const data = r.value;
    const url = data instanceof JsonObject && unknownKeys(data, ['RedirectURL']).length === 0 ? providerPageUrl(field(data, 'RedirectURL')) : null;
    if (!url) return providerError('unavailable', 'SUMIT beginredirect: Success without exactly an https Data.RedirectURL');
    return providerOk({ redirectUrl: url, amount: { amountMinor: total, currency }, expiresBy: new Date(answeredAt + expirationHours * 3_600_000) });
  }

  /**
   * What the page's return URL says (`OG-PaymentID`, `OG-CustomerID`, `OG-ExternalIdentifier`).
   * Unsigned and may never arrive: use it only to choose which payment to read (getPayment).
   */
  readCheckoutReturn(query: URLSearchParams | string): SumitCheckoutReturn {
    const q = typeof query === 'string' ? new URLSearchParams(query.startsWith('?') ? query.slice(1) : query) : query;
    const one = (k: string) => {
      const all = q.getAll(k);
      return all.length === 1 && all[0] !== '' ? all[0]! : null;
    };
    const paymentId = one('OG-PaymentID');
    const customerId = one('OG-CustomerID');
    return { paymentId: isId(paymentId) ? paymentId : null, customerId: isId(customerId) ? customerId : null, reference: one('OG-ExternalIdentifier') };
  }

  private async getPaymentUnsafe(paymentId: string): Promise<ReadResult<SumitBillingPayment>> {
    if (!isId(paymentId)) return invalid('paymentId must be a positive integer id, as a string');
    const r = await callSumit(this.transport, 'read', SUMIT_BILLING_ENDPOINTS.GET_PAYMENT, { PaymentID: new RawId(paymentId) });
    if (!r.ok) return r;
    const data = r.value;
    if (!(data instanceof JsonObject) || unknownKeys(data, ['Payment']).length > 0) return providerError('unavailable', 'SUMIT payments/get: Data is not { Payment }');
    const p = readPayment(field(data, 'Payment'));
    if (!p.ok) return providerError('unavailable', `SUMIT payments/get: ${p.why}`);
    if (p.payment.paymentId !== paymentId) return providerError('unavailable', `SUMIT payments/get: asked for ${paymentId}, got ${p.payment.paymentId}`);
    return providerOk(p.payment);
  }

  private async listPaymentsUnsafe(window: ListWindow, reference?: string): Promise<ReadResult<AccountPayments>> {
    if (!window || typeof window !== 'object') return invalid('the window is required');
    const { from, to, maxPages = 20 } = window;
    const fromMs = timeOf(from);
    const toMs = timeOf(to);
    if (fromMs === null || toMs === null || fromMs > toMs) return invalid('from and to must be valid dates with from <= to');
    if (!Number.isInteger(maxPages) || maxPages < 1) return invalid('maxPages must be a positive integer');
    const range = { Date_From: new Date(fromMs).toISOString(), Date_To: new Date(toMs).toISOString() };

    const listedFrom = new Date();
    const payments: SumitBillingPayment[] = [];
    const seen = new Set<string>();
    let unreadable = 0;
    const unreadableIds: string[] = [];
    const partial: NonNullable<AccountPayments['partial']> = [];
    let complete = false;
    let offset = 0;
    for (let request = 0; request < maxPages; request++) {
      const r = await callSumit(this.transport, 'read', SUMIT_BILLING_ENDPOINTS.LIST_PAYMENTS, { ...range, StartIndex: offset });
      const page = r.ok ? listPage(r.value) : null;
      if (!page) {
        // Nothing read yet: the read failed. Otherwise what was read stays, as an incomplete
        // listing: a valid attempt already seen stays a candidate checkoutOutcome must not lose.
        if (request === 0) return r.ok ? providerError('unavailable', 'SUMIT payments/list: Data is not { Payments, HasNextPage }') : r;
        break;
      }
      // A payment listed twice is kept in every version: the versions may disagree, and each is
      // evidence. The listing is then not known to be whole.
      let overlap = false;
      for (const raw of page.rows) {
        const p = readPayment(raw);
        if (!p.ok) {
          unreadable++;
          if (reference === undefined && raw instanceof JsonObject) {
            const row = partialRenewal(raw);
            if (row) partial.push(row);
          }
          // The row's own id, when that much can be read: it may be another version of a payment
          // read elsewhere, and checkoutOutcome must see that.
          const id = raw instanceof JsonObject ? readId(field(raw, 'ID')) : undefined;
          // A row that is, or may be, an attempt of this checkout (its reference is ours or cannot
          // be read) is an attempt whose customer and status are unknown: it may contradict every
          // attempt read. Its id is then not listed, so checkoutOutcome treats it as a row that
          // may be a version of any payment, and decides no money outcome.
          const ref = raw instanceof JsonObject ? field(raw, 'ExternalIdentifier') : undefined;
          const keepId = reference === undefined || (typeof ref === 'string' && isOtherReference(ref, reference));
          // It answers the window too: a row not shown inside it contradicts the listing.
          const date = raw instanceof JsonObject ? field(raw, 'Date') : undefined;
          if (!(typeof date === 'string' && datedWithin(date, fromMs, toMs))) overlap = true;
          if (id?.state === 'value') {
            // An id seen before, read or not, is a listing that overlaps.
            if (seen.has(id.value)) overlap = true;
            seen.add(id.value);
            if (keepId) unreadableIds.push(id.value);
          }
        } else {
          // Every row answers the window asked for: one dated outside it (or not placed in time)
          // contradicts the listing, whichever checkout it belongs to.
          if (!datedWithin(p.payment.date, fromMs, toMs)) overlap = true;
          if (seen.has(p.payment.paymentId)) overlap = true;
          seen.add(p.payment.paymentId);
          payments.push(p.payment);
        }
      }
      // swagger: a page holds at most 1000 rows ("Add 1000 to StartIndex to request the next
      // page"). A longer page, or a payment listed twice (pages that overlap), breaks that
      // contract: the listing is then not known to be whole.
      if (page.rows.length > PAGE_ROWS || overlap) break;
      if (!page.next) {
        // An empty page after one that promised more contradicts it: not known to be whole.
        complete = request === 0 || page.rows.length > 0;
        break;
      }
      // A page promising more but shorter than a full one cannot be continued safely.
      if (page.rows.length !== PAGE_ROWS) break;
      offset += PAGE_ROWS;
    }
    return providerOk({
      listedFrom, window: { from: new Date(fromMs), to: new Date(toMs) },
      complete, unreadable, unreadableIds, payments,
      ...(partial.length ? { partial } : {}),
    });
  }

  private async findPaymentsByReferenceUnsafe(reference: string, window: ListWindow): Promise<ReadResult<CheckoutPayments>> {
    if (!isWellFormedReference(reference)) return invalid('reference must be a well-formed reference');
    const result = await this.listPaymentsUnsafe(window, reference);
    if (!result.ok) return result;
    let { payments, ...listing } = result.value;
    // A listing leaves out the authorization number, which is what proves an approval. A payment
    // that cannot be read whole stays as listed, and counts as an unreadable version of itself:
    // checkoutOutcome then says unknown.
    for (const id of attemptsToRead(reference, payments)) {
      const whole = await this.getPaymentUnsafe(id);
      if (whole.ok) payments = withWholePayment(payments, whole.value);
      else {
        listing.unreadable++;
        listing.unreadableIds.push(id);
      }
    }
    return providerOk({ ...listing, ...classifyCheckoutPayments(reference, payments) });
  }

  private async subscribeOnSavedMethodUnsafe(params: SubscribeOnSavedMethodParams): Promise<MutationResult<SubscribeOnSavedMethodValue>> {
    if (!params || typeof params !== 'object') return invalid('the subscription is required');
    const { reference, customerId, paymentMethodId, amount, item, dateStart } = params;
    if (!isWellFormedReference(reference)) return invalid('reference must be 1 to 1000 characters, with no surrounding spaces or control characters');
    if (!isId(customerId)) return invalid('customerId must be a positive integer id, as a string');
    if (!isId(paymentMethodId)) return invalid('paymentMethodId must be a positive integer id, as a string');
    const money = snapshotMoney(amount);
    if (typeof money === 'string') return invalid(money);
    if (!item || typeof item !== 'object') return invalid('item.name is required');
    const { name, id } = item;
    if (!isText(name)) return invalid('item.name is required');
    if (id !== undefined && !isPositiveSafeInt(id)) return invalid('item.id must be a positive integer');
    if (dateStart !== undefined && !isDay(dateStart)) return invalid('dateStart must be a YYYY-MM-DD day');
    // A later start charges nothing today, and the answer is judged so: it must be later.
    if (dateStart !== undefined && dateStart <= latestToday(new Date())) return invalid('dateStart must be after today (UTC and Israel); omit it to charge today');

    const sentAt = Date.now();
    const r = await callSumit(
      this.transport,
      'mutation',
      SUMIT_BILLING_ENDPOINTS.RECURRING_CHARGE,
      {
        Customer: { ID: new RawId(customerId) },
        // swagger `Typed.PaymentMethod.ID`: "When positive, supported operations select/reactivate that saved method".
        PaymentMethod: { ID: new RawId(paymentMethodId) },
        // swagger `ChargeRecurringItem`: Recurrence 0 = continuous; Description is the "Recurring record description".
        Items: [
          {
            Item: { Name: name, ...(id !== undefined ? { ID: id } : {}) },
            Quantity: 1,
            UnitPrice: new RawAmount(money.amountMinor),
            Currency: CURRENCY_CODE.get(money.currency as SumitCurrency),
            Duration_Months: 1,
            Recurrence: 0,
            Description: reference,
            ...(dateStart !== undefined ? { Date_Start: dateStart } : {}),
          },
        ],
        VATIncluded: true,
      }
    );
    const lookup = 'findRecurringByReference';
    if (!r.ok) return r;
    const answeredAt = Date.now();
    const j = judgeRecurringCharge(r.value, { customerId, paymentMethodId, reference, amount: money, startsLater: dateStart !== undefined, sentAt, answeredAt });
    const evidence = r.value === undefined ? {} : answerEvidence(r.value, 'Data').ids;
    if (j.verdict === 'unclear') return lostAnswer('recurring/charge', j.why, lookup, evidence);
    if (j.verdict === 'rejected') {
      const p = j.payment;
      return providerError('rejected', `SUMIT recurring/charge: declined${p.providerStatusDescription ? `: ${p.providerStatusDescription}` : ''}`, {
        ...(p.providerStatus ? { providerCode: p.providerStatus } : {}),
      });
    }
    return providerOk({ recurringItemId: j.recurringItemId, customerId: j.customerId, payment: j.payment, documentId: j.documentId });
  }

  private async cancelRecurringUnsafe(params: { customerId: string; recurringItemId: string }): Promise<MutationResult<void>> {
    if (!params || typeof params !== 'object') return invalid('the standing order is required');
    const { customerId, recurringItemId } = params;
    if (!isId(customerId) || !isId(recurringItemId)) return invalid('customerId and recurringItemId must be positive integer ids, as strings');
    const r = await callSumit(this.transport, 'mutation', SUMIT_BILLING_ENDPOINTS.RECURRING_CANCEL, {
      Customer: { ID: new RawId(customerId) },
      RecurringCustomerItemID: new RawId(recurringItemId),
    });
    if (!r.ok) return r;
    const data = r.value;
    if (data === undefined || data === null || (data instanceof JsonObject && data.entries.size === 0)) return providerOk(undefined);
    return lostAnswer('recurring/cancel', 'Success with data the swagger does not have', 'findRecurringByReference', answerEvidence(data, 'Data').ids);
  }

  private async listRecurringForCustomerUnsafe(customer: SumitCustomerRef): Promise<ReadResult<SumitStandingOrders>> {
    const ref = customerRefBody(customer);
    if (!ref) return invalid('customer needs a positive integer id (as a string) or an externalIdentifier');
    const listedFrom = new Date();
    const r = await callSumit(this.transport, 'read', SUMIT_BILLING_ENDPOINTS.RECURRING_LIST, { Customer: ref, IncludeInactive: true });
    if (!r.ok) return r;
    const data = r.value;
    const rows: JsonTree | undefined = data instanceof JsonObject && unknownKeys(data, ['RecurringItems']).length === 0 ? field(data, 'RecurringItems') : undefined;
    if (!Array.isArray(rows)) return providerError('unavailable', 'SUMIT recurring/listforcustomer: Data is not { RecurringItems }');
    const items: SumitStandingOrder[] = [];
    let unreadable = 0;
    for (const raw of rows) {
      const item = readRecurringItem(raw);
      if (item) items.push(item);
      else unreadable++;
    }
    return providerOk({ listedFrom, items, unreadable });
  }

  private async findRecurringByReferenceUnsafe(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitStandingOrder>>> {
    if (!isText(reference)) return invalid('reference is required');
    const result = await this.listRecurringForCustomerUnsafe(customer);
    if (!result.ok) return result;
    const { listedFrom, items, unreadable } = result.value;
    const proven = items.filter((i) => i.description === reference);
    const others = items.filter((i) => i.description !== reference);
    const candidates = [...proven, ...others];
    if (proven.length > 1) return providerOk({ status: 'unknown', reason: `${proven.length} standing orders carry this reference`, candidates });
    if (unreadable > 0) return providerOk({ status: 'unknown', reason: `${unreadable} item(s) could not be read`, candidates });
    // SUMIT lists our reference as we sent it (recorded 2026-12-15), so the one item that carries it is ours.
    if (proven.length === 1) return providerOk({ status: 'found', value: proven[0]! });
    // The description is also text a person may edit in SUMIT: without ours, another item is no proof of absence.
    if (others.length > 0) return providerOk({ status: 'unknown', reason: `none of the ${others.length} item(s) listed carries this reference; one of them may be ours with its description changed`, candidates });
    return providerOk({ status: 'proven_absent', listedFrom });
  }

  /** Every error message leaves without the key: SUMIT's text, or any value echoed from its body, may carry it. */
  private hide<R extends { ok: true } | { ok: false; error: { message: string; evidence?: Record<string, string> } }>(r: R): R {
    if (r.ok) return r;
    const clean = (t: string) => withoutSecret(t, this.transport.apiKey);
    const { evidence, ...error } = r.error;
    // The free-text fields: the message, and a provider code echoed from SUMIT's Status. `kind`
    // is this adapter's own word and is never touched.
    const providerCode = 'providerCode' in error && typeof error.providerCode === 'string' ? { providerCode: clean(error.providerCode) } : {};
    return {
      ...r,
      error: {
        ...error,
        ...providerCode,
        message: clean(r.error.message),
        // Evidence keys are paths of SUMIT's body: its keys may echo anything.
        ...(evidence ? { evidence: Object.fromEntries(Object.entries(evidence).map(([k, v]) => [clean(k), clean(v)])) } : {}),
      },
    };
  }

  /**
   * Open SUMIT's hosted billing page (`/billing/payments/beginredirect/`) for the lines, in one
   * payment (`MaximumPayments: 1`), with our reference. Moves no money: a failure is `unavailable`
   * and may be retried with the same reference (a page whose answer was lost has a link nobody
   * holds).
   */
  async beginCheckout(params: BeginCheckoutParams): Promise<ReadResult<BeginCheckoutValue>> {
    return this.hide(await this.beginCheckoutUnsafe(params));
  }

  /** One payment (`/billing/payments/get/`), read whole; `unavailable` when it cannot be. */
  async getPayment(paymentId: string): Promise<ReadResult<SumitBillingPayment>> {
    return this.hide(await this.getPaymentUnsafe(paymentId));
  }

  /** All customers and references. A full read requires complete and zero unreadable rows. */
  async listPayments(window: ListWindow): Promise<ReadResult<AccountPayments>> {
    return this.hide(await this.listPaymentsUnsafe(window));
  }

  /**
   * Every payment in the window that bears on the checkout `reference`
   * (`/billing/payments/list/`, at most `maxPages` requests). Judge it with checkoutOutcome.
   */
  async findPaymentsByReference(reference: string, window: ListWindow): Promise<ReadResult<CheckoutPayments>> {
    return this.hide(await this.findPaymentsByReferenceUnsafe(reference, window));
  }

  /**
   * A monthly standing order on the first payment's card (`/billing/recurring/charge/`, with
   * `PaymentMethod.ID` pinned: never the customer's current method). See judgeRecurringCharge.
   * - `ok`: exactly one standing order; with `dateStart`, nothing charged today.
   * - `rejected`: a charge today, cleanly declined, that created nothing.
   * - `unknown_outcome` (with `evidence`): anything else. Resolve with findRecurringByReference.
   */
  async subscribeOnSavedMethod(params: SubscribeOnSavedMethodParams): Promise<MutationResult<SubscribeOnSavedMethodValue>> {
    return this.hide(await this.subscribeOnSavedMethodUnsafe(params));
  }

  /**
   * Cancel a standing order (`/billing/recurring/cancel/`). `ok` only from a clean Success with no
   * data (the schema has none). Anything else is `unknown_outcome`: read the item's status with
   * findRecurringByReference; repeating the cancel is harmless.
   */
  async cancelRecurring(params: { customerId: string; recurringItemId: string }): Promise<MutationResult<void>> {
    return this.hide(await this.cancelRecurringUnsafe(params));
  }

  /** All standing orders, including inactive ones and repeated descriptions. */
  async listRecurringForCustomer(customer: SumitCustomerRef): Promise<ReadResult<SumitStandingOrders>> {
    return this.hide(await this.listRecurringForCustomerUnsafe(customer));
  }

  /**
   * The standing order our reference created, among the customer's items
   * (`/billing/recurring/listforcustomer/` with `IncludeInactive`; one response, no paging).
   * `found` when exactly one item carries our reference as its `Description` (SUMIT lists it as we
   * sent it) and every item could be read, whatever other items say; `proven_absent` only when the
   * customer has no item at all; otherwise `unknown` with candidates: a person may have edited a
   * description in SUMIT.
   */
  async findRecurringByReference(reference: string, customer: SumitCustomerRef): Promise<ReadResult<Lookup<SumitStandingOrder>>> {
    return this.hide(await this.findRecurringByReferenceUnsafe(reference, customer));
  }

}
