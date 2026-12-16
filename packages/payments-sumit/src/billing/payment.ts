/**
 * Reading a SUMIT payment (swagger `Typed.Payment` and `Typed.PaymentMethod`, as published on
 * 2026-12-14), closed and whole.
 *
 * Both schemas are `additionalProperties: false`, so every field a payment may carry is known.
 * A payment is read only when every field is one the schema has and every value is in its
 * documented form; otherwise it is not a payment we can hold, and the caller fails (a read) or
 * counts it as unreadable (a listing). So no field is ever ignored, and one field cannot hide
 * what another says.
 *
 * Roles:
 * - judged: `ID`, `ValidPayment`, `Amount`, `Currency`, `ExternalIdentifier`, the instalment
 *   amounts (a split payment is not one we sold), `PaymentMethod.ID` / `Type`;
 * - information, any value in its documented form: the rest;
 * - must say nothing: the card number, CVV, track 2 and the direct-debit details. SUMIT returns
 *   none of them on the test organization; a payment that does is not one we can hold.
 */
import { field, unknownKeys, type JsonObject, type JsonTree } from './json.js';
import {
  DOCUMENT_CURRENCY,
  PAYMENT_METHOD_TYPE,
  is,
  isAbsent,
  readAmount,
  readBool,
  readDate,
  readEnum,
  readId,
  readIdList,
  readInt,
  readLastDigits,
  readObject,
  readString,
  saysNoNumber,
  saysNoString,
  valueOrNull,
  type Read,
} from './read.js';
import type { SumitBillingPayment, SumitBillingPaymentMethod } from './types.js';

/** swagger `Typed.Payment` (2026-12-14). */
export const PAYMENT_FIELDS: readonly string[] = Object.freeze([
  'ID', 'CustomerID', 'Date', 'ValidPayment', 'Status', 'StatusDescription', 'Amount', 'Currency',
  'PaymentMethod', 'AuthNumber', 'FirstPaymentAmount', 'NonFirstPaymentAmount', 'RecurringCustomerItemIDs',
  'ExternalIdentifier', 'DocumentID',
]);
/** swagger `Typed.PaymentMethod` (2026-12-14). */
export const METHOD_FIELDS: readonly string[] = Object.freeze([
  'ID', 'CustomerID', 'CreditCard_Number', 'CreditCard_LastDigits', 'CreditCard_ExpirationMonth',
  'CreditCard_ExpirationYear', 'CreditCard_CVV', 'CreditCard_Track2', 'CreditCard_CitizenID',
  'CreditCard_CardMask', 'CreditCard_Token', 'DirectDebit_Bank', 'DirectDebit_Branch',
  'DirectDebit_Account', 'DirectDebit_ExpirationDate', 'DirectDebit_MaximumAmount', 'Type',
]);
/**
 * Fields that must say nothing, each by its swagger type: a nullable string is absent, null or '';
 * a nullable number is absent or null (an empty string is not its documented form).
 */
const METHOD_SAYS_NOTHING: ReadonlyArray<readonly [string, (v: JsonTree | undefined) => boolean]> = Object.freeze([
  ['CreditCard_Number', saysNoString],
  ['CreditCard_CVV', saysNoString],
  ['CreditCard_Track2', saysNoString],
  ['DirectDebit_Bank', saysNoNumber],
  ['DirectDebit_Branch', saysNoNumber],
  ['DirectDebit_Account', saysNoNumber],
  ['DirectDebit_ExpirationDate', saysNoString],
  ['DirectDebit_MaximumAmount', saysNoNumber],
] as const);

export type PaymentRead = { ok: true; payment: SumitBillingPayment } | { ok: false; why: string };


// Only for tracking an unreadable payment until a later listing. Never evidence for approval.
export function partialRenewal(raw: JsonObject): import('@nehorai/payments/core').RenewalRow | null {
  const p = (key: string) => field(raw, key);
  const paymentId = valueOrNull(readId(p('ID')));
  const customerId = valueOrNull(readId(p('CustomerID')));
  const amountMinor = valueOrNull(readAmount(p('Amount'), 'value'));
  const currency = valueOrNull(readEnum(p('Currency'), DOCUMENT_CURRENCY));
  if (!paymentId || !customerId || amountMinor === null || !currency) return null;
  return {
    payment: { paymentId, customerId, amountMinor, currency, date: valueOrNull(readDate(p('Date'))), paymentMethodId: null, documentId: null },
    recurringItemIds: valueOrNull(readIdList(p('RecurringCustomerItemIDs'))) ?? [],
    reference: valueOrNull(readString(p('ExternalIdentifier'))),
    shown: 'unsure',
  };
}

/** Reads one `Typed.Payment`. */
export function readPayment(raw: JsonTree | undefined): PaymentRead {
  const fail = (why: string): PaymentRead => ({ ok: false, why });
  const payObj = readObject(raw);
  if (payObj.state !== 'value') return fail('the payment is not an object');
  const pay = payObj.value;
  const methodObj = readObject(field(pay, 'PaymentMethod'));
  if (methodObj.state === 'unreadable') return fail('Payment.PaymentMethod is not an object');
  const pm: JsonObject | null = valueOrNull(methodObj);

  const extra = [...unknownKeys(pay, PAYMENT_FIELDS).map((k) => `Payment.${k}`), ...(pm ? unknownKeys(pm, METHOD_FIELDS).map((k) => `PaymentMethod.${k}`) : [])];
  if (extra.length > 0) return fail(`fields the swagger does not have: ${extra.join(', ')}`);
  const speaking = pm ? METHOD_SAYS_NOTHING.filter(([k, silent]) => !silent(field(pm, k))).map(([k]) => k) : [];
  if (speaking.length > 0) return fail(`the payment method names ${speaking.join(', ')}`);

  const p = (k: string) => field(pay, k);
  const m = (k: string) => (pm ? field(pm, k) : undefined);
  const f = {
    'Payment.ID': readId(p('ID')),
    'Payment.CustomerID': readId(p('CustomerID')),
    'Payment.Date': readDate(p('Date')),
    'Payment.ValidPayment': readBool(p('ValidPayment')),
    'Payment.Status': readString(p('Status')),
    'Payment.StatusDescription': readString(p('StatusDescription')),
    // A payment's amount: 0 is an amount (a wrong one), not a missing field.
    'Payment.Amount': readAmount(p('Amount'), 'value'),
    'Payment.Currency': readEnum(p('Currency'), DOCUMENT_CURRENCY),
    'Payment.AuthNumber': readString(p('AuthNumber')),
    // A first instalment of 0 is an amount that contradicts the whole one, not a missing field;
    // NonFirstPaymentAmount 0 is no further instalment.
    'Payment.FirstPaymentAmount': readAmount(p('FirstPaymentAmount'), 'value'),
    'Payment.NonFirstPaymentAmount': readAmount(p('NonFirstPaymentAmount')),
    'Payment.RecurringCustomerItemIDs': readIdList(p('RecurringCustomerItemIDs')),
    'Payment.ExternalIdentifier': readString(p('ExternalIdentifier')),
    'Payment.DocumentID': readId(p('DocumentID')),
    'PaymentMethod.ID': readId(m('ID')),
    'PaymentMethod.CustomerID': readId(m('CustomerID')),
    'PaymentMethod.CreditCard_LastDigits': readLastDigits(m('CreditCard_LastDigits')),
    'PaymentMethod.CreditCard_ExpirationMonth': readInt(m('CreditCard_ExpirationMonth'), 1, 12),
    'PaymentMethod.CreditCard_ExpirationYear': readInt(m('CreditCard_ExpirationYear'), 2000, 2200),
    'PaymentMethod.CreditCard_CitizenID': readString(m('CreditCard_CitizenID')),
    'PaymentMethod.CreditCard_CardMask': readString(m('CreditCard_CardMask')),
    'PaymentMethod.CreditCard_Token': readString(m('CreditCard_Token')),
    'PaymentMethod.Type': readEnum(m('Type'), PAYMENT_METHOD_TYPE),
  } satisfies Record<string, Read<unknown>>;

  const unreadable = Object.entries(f).filter(([, r]) => r.state === 'unreadable').map(([k]) => k);
  if (unreadable.length > 0) return fail(`unreadable ${unreadable.join(', ')}`);
  const id = f['Payment.ID'];
  if (id.state !== 'value') return fail('the payment has no id');
  // swagger: Payment.CustomerID and Payment.DocumentID are non-nullable int64s; only DocumentID
  // documents 0 ("zero when no linked document").
  if (f['Payment.CustomerID'].state !== 'value') return fail(`payment ${id.value} names no customer`);
  const doc = p('DocumentID');
  if (doc === undefined || doc === null) return fail(`payment ${id.value} has no DocumentID`);
  const at = `payment ${id.value}`;
  const valid = f['Payment.ValidPayment'];
  if (valid.state !== 'value') return fail(`${at} has no ValidPayment`);
  const amount = f['Payment.Amount'];
  const currency = f['Payment.Currency'];
  if (amount.state !== 'value' || currency.state !== 'value') return fail(`${at} has no amount and currency`);
  // One payment of the whole amount: the first instalment is the amount or unstated, and there is no other.
  const first = f['Payment.FirstPaymentAmount'];
  if ((!isAbsent(first) && !is(first, amount.value)) || !isAbsent(f['Payment.NonFirstPaymentAmount'])) return fail(`${at} is split into instalments`);
  const customers = new Set([f['Payment.CustomerID'], f['PaymentMethod.CustomerID']].flatMap((r) => (r.state === 'value' ? [r.value] : [])));
  if (customers.size > 1) return fail(`${at} names customers ${[...customers].join(', ')}`);
  // A valid payment says positively that it is a card payment.
  if (valid.value && !is(f['PaymentMethod.Type'], 'credit_card')) return fail(`${at} is valid but does not state a credit card`);
  const status = f['Payment.Status'];
  const description = f['Payment.StatusDescription'];

  const method: SumitBillingPaymentMethod | null = pm
    ? {
        id: valueOrNull(f['PaymentMethod.ID']),
        type: valueOrNull(f['PaymentMethod.Type']),
        lastDigits: valueOrNull(f['PaymentMethod.CreditCard_LastDigits']),
        expirationMonth: valueOrNull(f['PaymentMethod.CreditCard_ExpirationMonth']),
        expirationYear: valueOrNull(f['PaymentMethod.CreditCard_ExpirationYear']),
      }
    : null;
  const recurring = f['Payment.RecurringCustomerItemIDs'];
  const payment: SumitBillingPayment = {
      paymentId: id.value,
      customerId: [...customers][0] ?? null,
      validPayment: valid.value,
      status: 'unknown',
      amount: { amountMinor: amount.value, currency: currency.value },
      reference: valueOrNull(f['Payment.ExternalIdentifier']),
      documentId: valueOrNull(f['Payment.DocumentID']),
      authNumber: valueOrNull(f['Payment.AuthNumber']),
      date: valueOrNull(f['Payment.Date']),
      paymentMethod: method,
      recurringItemIds: recurring.state === 'value' ? recurring.value : [],
      providerStatus: valueOrNull(status),
      providerStatusDescription: valueOrNull(description),
  };
  payment.status = derivedStatus(payment);
  return { ok: true, payment };
}

/**
 * The one form a clean decline is recorded in (test organization, 2026-12-14, codes 003 and 004):
 * `Status` an issuer code of three digits other than "000" (Shva's approval), and
 * `StatusDescription` absent or ` (קוד <the same code>)`. Any other text may say anything,
 * approval included, so it is not a clean decline until its form is recorded here.
 */
const DECLINE_DESCRIPTION = /^ ?\(קוד (\d{3})\)$/;

/**
 * The forms an approval is recorded in (2026-12-15): ` (קוד 000)` from payments/get and
 * payments/list, `מאושר (קוד 000)` from the answer to recurring/charge.
 */
const APPROVAL_DESCRIPTION = /^(?: |מאושר )?\(קוד 000\)$/;

export const isId = (v: unknown) => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v);
const isNullable = (v: unknown, check: (x: unknown) => boolean) => v === null || check(v);
const isText = (v: unknown) => typeof v === 'string';
const isWhole = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * Why a value is not a payment fact as readPayment makes it, or undefined. Facts reach the pure
 * judges from the app (a stored listing, a copy): each field must have its type, so a missing or
 * undefined field is never read as "none".
 */
export function factProblem(p: unknown): string | undefined {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'it is not an object';
  const f = p as Record<string, unknown>;
  const amount = f.amount as Record<string, unknown> | null;
  const method = f.paymentMethod as Record<string, unknown> | null;
  const checks: Array<[string, boolean]> = [
    ['paymentId', isId(f.paymentId)],
    ['customerId', isNullable(f.customerId, isId)],
    ['validPayment', typeof f.validPayment === 'boolean'],
    ['status', f.status === 'succeeded' || f.status === 'failed' || f.status === 'unknown'],
    ['amount', !!amount && typeof amount === 'object' && isWhole(amount.amountMinor) && (amount.amountMinor as number) >= 0 && isText(amount.currency)],
    ['reference', isNullable(f.reference, isText)],
    ['documentId', isNullable(f.documentId, isId)],
    ['authNumber', isNullable(f.authNumber, isText)],
    ['date', isNullable(f.date, isText)],
    [
      'paymentMethod',
      method === null ||
        (!!method &&
          typeof method === 'object' &&
          isNullable(method.id, isId) &&
          isNullable(method.type, isText) &&
          isNullable(method.lastDigits, isText) &&
          isNullable(method.expirationMonth, isWhole) &&
          isNullable(method.expirationYear, isWhole)),
    ],
    ['recurringItemIds', Array.isArray(f.recurringItemIds) && f.recurringItemIds.every(isId)],
    ['providerStatus', isNullable(f.providerStatus, isText)],
    ['providerStatusDescription', isNullable(f.providerStatusDescription, isText)],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([k]) => k);
  return bad.length > 0 ? `its ${bad.join(', ')} is not in form` : undefined;
}

/** The status SUMIT's own fields prove (see SumitBillingPayment.status). */
function derivedStatus(p: SumitBillingPayment): SumitBillingPayment['status'] {
  return paymentContradiction(p) !== undefined ? 'unknown' : p.validPayment ? 'succeeded' : 'failed';
}

/**
 * The status a judge may act on: re-derived from SUMIT's own fields, and `unknown` when the
 * stated `status` disagrees (a fact built or changed by hand says two things).
 */
export function judgedStatus(p: SumitBillingPayment): SumitBillingPayment['status'] {
  const derived = derivedStatus(p);
  return derived === p.status ? derived : 'unknown';
}

/**
 * SUMIT's free text is never quoted in a reason: a reason reaches logs, and the text may carry
 * anything SUMIT echoes (the key we sent included). A three-digit issuer code is shown; anything
 * else is named by its form.
 */
const shown = (v: unknown) => (typeof v === 'string' && /^\d{3}$/.test(v) ? v : v === null ? 'absent' : 'not an issuer code');
const code = shown;

/** An authorization number: printable ASCII, no spaces. */
const AUTH_NUMBER = /^[\x21-\x7e]+$/;

/**
 * Why a payment says two things, or undefined when it says one. Judged on SUMIT's own fields
 * (`validPayment`), never on `status`, which this decides:
 * - a decline must be clean (declineContradiction);
 * - a valid payment must be in the approval form, closed: issuer status "000", an authorization
 *   number, and a description absent or in a recorded form (APPROVAL_DESCRIPTION).
 *
 * Recorded on the test organization on 2026-12-15, from payments/get. payments/list shows the same
 * approved payment with no authorization number and no document, so there `listed` lets the
 * number be absent: that row does not contradict itself, but it does not prove an approval either.
 */
export function paymentContradiction(p: SumitBillingPayment, { listed = false } = {}): string | undefined {
  if (!p.validPayment) return declineContradiction(p);
  if (p.providerStatus !== '000') return `it is valid, but its status is ${code(p.providerStatus)}, not 000 (approved)`;
  if (!(listed && p.authNumber === null) && (typeof p.authNumber !== 'string' || !AUTH_NUMBER.test(p.authNumber))) return 'it is valid, but has no authorization number';
  const d = p.providerStatusDescription;
  if (d !== null && (typeof d !== 'string' || !APPROVAL_DESCRIPTION.test(d))) return 'it is valid, but its description is not the approval form';
  return undefined;
}

/**
 * Why a declined payment is not a clean decline, or undefined when it is: an authorization, a
 * document contradicts `ValidPayment: false`, and so does any status or
 * description outside the recorded decline form.
 */
function declineContradiction(p: SumitBillingPayment): string | undefined {
  // This flow pays only by card (the page and the pinned saved card): the recorded declines state
  // a credit card (Type 1). A decline of another method, or of none stated, is not the card's.
  if (p.paymentMethod?.type !== 'credit_card') return 'a payment method that is not a card';
  return approvalSign(p);
}

/** What in a payment says it may have moved money, or undefined for a decline by any method. */
export function approvalSign(p: Pick<SumitBillingPayment, 'validPayment' | 'authNumber' | 'documentId' | 'providerStatus' | 'providerStatusDescription'>): string | undefined {
  if (p.validPayment) return 'ValidPayment';
  if (p.authNumber !== null) return 'an authorization number';
  if (p.documentId !== null) return 'a document';
  const code = p.providerStatus;
  if (code === null || !/^\d{3}$/.test(code)) return `status ${shown(code)}, not an issuer code`;
  if (code === '000') return 'issuer status 000 (approved)';
  const d = p.providerStatusDescription;
  if (d !== null && DECLINE_DESCRIPTION.exec(d)?.[1] !== code) return 'a description that is not the recorded decline form';
  return undefined;
}

/** Only fill gaps in the listing and take the status derived from the whole payment. */
export function completesRow(row: SumitBillingPayment, whole: SumitBillingPayment): boolean {
  const completed = {
    ...row,
    status: whole.status,
    authNumber: row.authNumber ?? whole.authNumber,
    documentId: row.documentId ?? whole.documentId,
  };
  return JSON.stringify(completed) === JSON.stringify(whole);
}
