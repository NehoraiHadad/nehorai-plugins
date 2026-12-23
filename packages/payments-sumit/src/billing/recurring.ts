/**
 * SUMIT standing orders: the status map, reading `Typed.RecurringCustomerItem`, and judging the
 * answer to `/billing/recurring/charge/` (swagger as published on 2026-12-14).
 */
import type { RecurringStatus } from '@nehorai/payments';
import { JsonNumber, JsonObject, field, unknownKeys, type JsonTree } from './json.js';
import { judgedStatus, paymentContradiction, readPayment } from './payment.js';
import { DOCUMENT_CURRENCY, datedWithin, is, isAbsent, readAmount, readDate, readEnum, readId, readIdList, readInt, readObject, readString, valueOrNull } from './read.js';
import type { SumitMoney, SumitBillingPayment, SumitStandingOrder } from './types.js';

const CANCELED_BY_CUSTOMER = 13;

/**
 * swagger `Typed.RecurringCustomerItemStatus`, an integer: Active 0, Cancelled 1,
 * DisabledFailedBillingPayment 3, FinishedExpired 9, GracePeriod 11, PendingForFirstPayment 12,
 * CancelledByCustomer 13, PendingRetry 14. Anything else, a name or a numeric string included, is
 * `unknown`.
 *
 * 3 is `blocked`, not terminal: SUMIT resumes billing when the card is updated (rule N30,
 * https://help.sumit.co.il/he/articles/16442682).
 */
const RECURRING_STATUS = new Map<number, RecurringStatus>([
  [0, 'active'],
  [1, 'canceled'],
  [3, 'blocked'],
  [9, 'ended'],
  [11, 'in_dunning'],
  [12, 'pending_first_payment'],
  [CANCELED_BY_CUSTOMER, 'canceled'],
  [14, 'in_dunning'],
]);

export function mapRecurringStatus(value: unknown): RecurringStatus {
  const n = value instanceof JsonNumber ? (/^\d{1,3}$/.test(value.literal) ? Number(value.literal) : NaN) : value;
  return typeof n === 'number' && Number.isInteger(n) ? (RECURRING_STATUS.get(n) ?? 'unknown') : 'unknown';
}

/** swagger `Typed.RecurringCustomerItem`. */
const ITEM_FIELDS: readonly string[] = Object.freeze([
  'ID', 'Item', 'Quantity', 'UnitPrice', 'Date_Start', 'Date_Last', 'Date_NextBilling', 'Date_PreviousBilling', 'Status', 'Description',
]);

/**
 * swagger `Typed.RecurringItem`: an open schema (`additionalProperties` allowed), so other keys
 * are information; the keys it lists must still be in their documented form.
 */
const RECURRING_ITEM_FIELDS: ReadonlyArray<readonly [string, (v: JsonTree | undefined) => boolean]> = Object.freeze([
  ['ID', (v: JsonTree | undefined) => readId(v).state !== 'unreadable'],
  ['Name', isNullableString],
  ['Description', isNullableString],
  ['Price', isNullableNumber],
  ['Cost', isNullableNumber],
  ['ExternalIdentifier', isNullableString],
  ['SKU', isNullableString],
  // swagger Accounting_Typed_IncomeItemSearchMode: 0 to 5.
  ['SearchMode', (v: JsonTree | undefined) => readInt(v, 0, 5).state !== 'unreadable'],
  ['Properties', (v: JsonTree | undefined) => v === undefined || v === null || v instanceof JsonObject],
  ['Duration_Days', isNullableWhole],
  ['Duration_Months', isNullableWhole],
] as const);

function isNullableString(v: JsonTree | undefined): boolean {
  return v === undefined || v === null || typeof v === 'string';
}
function isNullableNumber(v: JsonTree | undefined): boolean {
  return v === undefined || v === null || v instanceof JsonNumber;
}
/** A nullable int64, as an integer literal. */
function isNullableWhole(v: JsonTree | undefined): boolean {
  return v === undefined || v === null || (v instanceof JsonNumber && /^-?(?:0|[1-9]\d{0,18})$/.test(v.literal) && BigInt(v.literal) <= 9_223_372_036_854_775_807n && BigInt(v.literal) >= -9_223_372_036_854_775_808n);
}

/** `Item` read by the documented types of its listed keys. */
function itemReadable(v: JsonTree | undefined): boolean {
  if (v === undefined || v === null) return true;
  if (!(v instanceof JsonObject)) return false;
  return RECURRING_ITEM_FIELDS.every(([k, ok]) => (v.entries.get(k) ?? []).every((x) => ok(x)));
}

/** Reads one standing order; null when any field is outside the schema or unreadable. */
export function readRecurringItem(raw: JsonTree | undefined): SumitStandingOrder | null {
  const o = readObject(raw);
  if (o.state !== 'value' || unknownKeys(o.value, ITEM_FIELDS).length > 0) return null;
  const g = (k: string) => field(o.value, k);
  const id = readId(g('ID'));
  const price = readAmount(g('UnitPrice'), 'value');
  const rawQuantity = g('Quantity');
  const quantity = rawQuantity instanceof JsonNumber ? Number(rawQuantity.literal) : null;
  const dates = ['Date_Start', 'Date_Last', 'Date_NextBilling', 'Date_PreviousBilling'].map((k) => readDate(g(k)));
  const description = readString(g('Description'));
  const status = g('Status');
  const item = g('Item');
  // swagger RecurringCustomerItemStatus: an integer of the listed values.
  const statusOk = status === undefined || status === null || (status instanceof JsonNumber && /^\d{1,3}$/.test(status.literal) && RECURRING_STATUS.has(Number(status.literal)));
  const currency = readEnum(item instanceof JsonObject ? field(item, 'Currency') : undefined, DOCUMENT_CURRENCY);
  if (currency.state === 'unreadable' || !isNullableNumber(rawQuantity) || (quantity !== null && !Number.isFinite(quantity))) return null;
  if (id.state !== 'value' || price.state === 'unreadable' || dates.some((d) => d.state === 'unreadable')) return null;
  if (description.state === 'unreadable' || !statusOk || !itemReadable(item)) return null;
  return {
    recurringItemId: id.value,
    status: mapRecurringStatus(status),
    providerStatus: status instanceof JsonNumber ? status.literal : null,
    ...(status instanceof JsonNumber && Number(status.literal) === CANCELED_BY_CUSTOMER ? { canceledBy: 'customer' as const } : {}),
    description: valueOrNull(description),
    unitAmountMinor: valueOrNull(price),
    quantity,
    currency: valueOrNull(currency),
    dateStart: valueOrNull(dates[0]!),
    dateNextBilling: valueOrNull(dates[2]!),
  };
}

/** swagger `Recurring_Charge_Response`. */
const CHARGE_DATA_FIELDS: readonly string[] = Object.freeze(['Payment', 'DocumentID', 'CustomerID', 'DocumentDownloadURL', 'RecurringCustomerItemIDs']);

/** What was sent, as the answer is checked against it. */
export interface SentRecurringCharge {
  customerId: string;
  paymentMethodId: string;
  /** Our reference: a payment that names another one is not this charge. */
  reference: string;
  amount: SumitMoney;
  /** When the request was sent and when its answer arrived (ms): a charge made by it is dated between. */
  sentAt: number;
  answeredAt: number;
  /** A later first charge was asked for: nothing is charged today. */
  startsLater: boolean;
}

export type RecurringJudgement =
  | { verdict: 'ok'; recurringItemId: string; customerId: string; payment: SumitBillingPayment | null; documentId: string | null }
  | { verdict: 'rejected'; payment: SumitBillingPayment }
  | { verdict: 'unclear'; why: string };

/**
 * How far SUMIT's clock may be from ours: an allowance, not a documented bound. The recorded charge
 * was dated within the call itself (2026-12-15).
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Judges a `/billing/recurring/charge/` answer, closed and positive.
 *
 * - `ok`: exactly one standing order created, for the customer sent (`CustomerID` must name it),
 *   and either
 *   - a later start: no payment, no document (nothing charged today), or
 *   - a start today: one valid card payment of exactly the amount, on the method pinned (when the
 *     payment states one), belonging to that standing order (or to none stated), and at most one
 *     document.
 * - `rejected`: a start today whose payment is a clean decline of exactly the amount, an explicit
 *   empty list of standing orders, and no document.
 * - anything else is unclear: SUMIT may have created a standing order or charged.
 *
 * Both `ok` answers are recorded (2026-12-15): a later start has `Payment` and `DocumentID` null; a
 * start today carries the payment, on the pinned method. UNVERIFIED (docs/sandbox-checklist.md):
 * the answer of a declined first charge. A later scheduled charge takes the customer's active card,
 * not the one sent here (recorded 2026-12-16).
 */
export function judgeRecurringCharge(data: JsonTree | undefined, sent: SentRecurringCharge): RecurringJudgement {
  const unclear = (why: string): RecurringJudgement => ({ verdict: 'unclear', why });
  const d = readObject(data);
  if (d.state !== 'value') return unclear('Success without Data');
  const extra = unknownKeys(d.value, CHARGE_DATA_FIELDS);
  if (extra.length > 0) return unclear(`fields the swagger does not have: ${extra.map((k) => `Data.${k}`).join(', ')}`);
  const created = readIdList(field(d.value, 'RecurringCustomerItemIDs'));
  const customer = readId(field(d.value, 'CustomerID'));
  const document = readId(field(d.value, 'DocumentID'));
  const url = readString(field(d.value, 'DocumentDownloadURL'));
  const rawPayment = field(d.value, 'Payment');
  if ([created, customer, document, url].some((r) => r.state === 'unreadable')) return unclear('an answer field is unreadable');
  // swagger: CustomerID is a non-nullable int64; it must name the customer sent.
  if (!is(customer, sent.customerId)) return unclear(`the answer names customer ${valueOrNull(customer) ?? 'none'}, not ${sent.customerId}`);

  let payment: SumitBillingPayment | null = null;
  if (rawPayment !== undefined && rawPayment !== null) {
    const r = readPayment(rawPayment);
    if (!r.ok) return unclear(r.why);
    payment = r.payment;
  }
  if (payment) {
    const at = `payment ${payment.paymentId}`;
    if (payment.reference !== null && payment.reference !== sent.reference) return unclear(`${at} carries reference ${payment.reference}, not ours`);
    if (!datedWithin(payment.date, sent.sentAt - CLOCK_SKEW_MS, sent.answeredAt + CLOCK_SKEW_MS)) return unclear(`${at} is dated ${payment.date ?? '(none)'}, not during the call`);
    if (payment.amount.amountMinor !== sent.amount.amountMinor || payment.amount.currency !== sent.amount.currency) {
      return unclear(`${at} is not the ${sent.amount.amountMinor} ${sent.amount.currency} minor units sent`);
    }
    if (payment.customerId !== null && payment.customerId !== sent.customerId) return unclear(`${at} is for customer ${payment.customerId}`);
    const method = payment.paymentMethod?.id ?? null;
    if (method !== null && method !== sent.paymentMethodId) return unclear(`${at} was charged to payment method ${method}, not the ${sent.paymentMethodId} pinned`);
    if (payment.documentId !== null && !isAbsent(document) && !is(document, payment.documentId)) return unclear(`${at} names two documents`);
  }

  if (sent.startsLater) {
    // Nothing is due today: any payment or document means SUMIT charged when we did not ask.
    if (payment || !isAbsent(document) || !isAbsent(url)) return unclear('a later first charge was asked for, but the answer shows a charge or a document today');
    if (created.state !== 'value' || created.value.length !== 1) return unclear(`standing orders created: ${created.state === 'value' ? created.value.length : 'not stated'}`);
    return { verdict: 'ok', recurringItemId: created.value[0]!, customerId: sent.customerId, payment: null, documentId: null };
  }
  if (!payment) return unclear('a charge today was asked for, but the answer has no payment');
  const contradiction = paymentContradiction(payment);
  if (contradiction) return unclear(`payment ${payment.paymentId}: ${contradiction}`);
  if (judgedStatus(payment) === 'failed') {
    const nothingCreated = created.state === 'value' && created.value.length === 0 && payment.recurringItemIds.length === 0;
    if (!nothingCreated || !isAbsent(document) || !isAbsent(url)) return unclear(`payment ${payment.paymentId} is declined, but the answer shows a standing order or a document`);
    return { verdict: 'rejected', payment };
  }
  if (judgedStatus(payment) !== 'succeeded') return unclear(`payment ${payment.paymentId} is ${payment.status}`);
  if (created.state !== 'value' || created.value.length !== 1) return unclear(`standing orders created: ${created.state === 'value' ? created.value.length : 'not stated'}`);
  const one = created.value[0]!;
  // The payment's own list: absent (null or missing), or exactly the one created. An explicit empty
  // list says the payment belongs to no standing order, against the answer.
  const listed = rawPayment instanceof JsonObject ? field(rawPayment, 'RecurringCustomerItemIDs') : undefined;
  const statesNone = Array.isArray(listed) && listed.length === 0;
  if (statesNone || (payment.recurringItemIds.length > 0 && !(payment.recurringItemIds.length === 1 && payment.recurringItemIds[0] === one))) {
    return unclear(`payment ${payment.paymentId} belongs to other standing orders than ${one}`);
  }
  return { verdict: 'ok', recurringItemId: one, customerId: sent.customerId, payment, documentId: valueOrNull(document) ?? payment.documentId };
}
