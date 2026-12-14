/**
 * Judging the answer to one money call (`/billing/payments/charge/`, `/billing/recurring/charge/`).
 *
 * The judgement is closed and positive. The swagger declares each response object
 * (`Payments_Charge_Response`, `Recurring_Charge_Response`, `Typed.Payment`,
 * `Typed.PaymentMethod`) with `additionalProperties: false`, so every field an answer may carry
 * is known, and each has a role below: judged (it must say what `ok` or `rejected` needs),
 * information (any readable value), or must-say-nothing. A field the endpoint's schema does not
 * have, or a value that cannot be read, makes the answer unclear. So no field of an answer is
 * ever ignored, and one field cannot hide what another says.
 *
 * `ok` and `rejected` each list what must be present and equal to what was sent; any other
 * answer is unclear.
 *
 * UNVERIFIED (docs/sandbox-checklist.md): that the returned CreditCard_Token is the token sent;
 * that a decline reports its payment ID, Amount and Currency; what a charge without instalments
 * puts in FirstPaymentAmount / NonFirstPaymentAmount; that a valid payment states its customer
 * and `PaymentMethod.Type`; that "none" is null, 0 or absent (all read the same).
 */
import { valuesAt, type JsonTree } from './json.js';
import type { SumitMoney } from './types.js';
import {
  DOCUMENT_CURRENCY,
  PAYMENT_METHOD_TYPE,
  idOrNull,
  isObject,
  readAmount,
  readBool,
  readEnum,
  readId,
  readIdList,
  readInt,
  readString,
  readableIds,
  type Read,
} from './read.js';

/** What was sent, as the answer is checked against it. */
export interface SentMoneyCall {
  amount: SumitMoney;
  card: { token: string; expirationMonth: number; expirationYear: number; citizenId?: string };
}

export type MoneyEndpoint = 'charge' | 'recurring';

export type Judgement =
  | { verdict: 'ok'; paymentId: string; customerId: string; documentId: string | null; recurringItemId: string | null }
  | { verdict: 'rejected' }
  | { verdict: 'unclear'; why: string };

/** swagger `Payments_Charge_Response` and `Recurring_Charge_Response`. */
const DATA_FIELDS: Readonly<Record<MoneyEndpoint, readonly string[]>> = Object.freeze({
  charge: Object.freeze(['Payment', 'DocumentID', 'DocumentNumber', 'CustomerID', 'DocumentDownloadURL']),
  recurring: Object.freeze(['Payment', 'DocumentID', 'CustomerID', 'DocumentDownloadURL', 'RecurringCustomerItemIDs']),
});
/**
 * swagger `Typed.Payment` as published on 2026-12-14, which added `ExternalIdentifier`
 * ("Caller-supplied identifier associated with the payment, when available") and `DocumentID`
 * ("... or zero when no linked document is available") to the June 2026 copy. SUMIT's live
 * answers carry both (test organization, 2026-12-14; fixtures/sumit-live.ts). The other lists
 * here are unchanged in that swagger.
 */
const PAYMENT_FIELDS: readonly string[] = Object.freeze([
  'ID', 'CustomerID', 'Date', 'ValidPayment', 'Status', 'StatusDescription', 'Amount', 'Currency',
  'PaymentMethod', 'AuthNumber', 'FirstPaymentAmount', 'NonFirstPaymentAmount', 'RecurringCustomerItemIDs',
  'ExternalIdentifier', 'DocumentID',
]);
/** swagger `Typed.PaymentMethod`. */
const METHOD_FIELDS: readonly string[] = Object.freeze([
  'ID', 'CustomerID', 'CreditCard_Number', 'CreditCard_LastDigits', 'CreditCard_ExpirationMonth',
  'CreditCard_ExpirationYear', 'CreditCard_CVV', 'CreditCard_Track2', 'CreditCard_CitizenID',
  'CreditCard_CardMask', 'CreditCard_Token', 'DirectDebit_Bank', 'DirectDebit_Branch',
  'DirectDebit_Account', 'DirectDebit_ExpirationDate', 'DirectDebit_MaximumAmount', 'Type',
]);
/** PaymentMethod fields that must say nothing on a card payment made with a token. */
const METHOD_SAYS_NOTHING: readonly string[] = Object.freeze([
  'CreditCard_Number', 'CreditCard_CVV', 'CreditCard_Track2', 'DirectDebit_Bank', 'DirectDebit_Branch',
  'DirectDebit_Account', 'DirectDebit_ExpirationDate', 'DirectDebit_MaximumAmount',
]);

/**
 * The ids a money answer names, keyed by where they were read, for `ProviderError.evidence`.
 * `data` is the tree of one `Data` (src/token/json.ts): every occurrence of a key named twice
 * is read, and every readable id is kept, whatever else in the answer is unreadable. Card data
 * never is.
 */
export function moneyEvidence(data: JsonTree): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (key: string, ids: string[]) => {
    const all = [...new Set([...(out[key]?.split(',') ?? []), ...ids])];
    if (all.length > 0) out[key] = all.join(',');
  };
  const ids = (path: string[]) => valuesAt(data, path).flatMap((v) => (idOrNull(v) === null ? [] : [idOrNull(v)!]));
  const lists = (path: string[]) => valuesAt(data, path).flatMap((v) => readableIds(v));
  add('Data.CustomerID', ids(['CustomerID']));
  add('Data.DocumentID', ids(['DocumentID']));
  add('Data.DocumentNumber', ids(['DocumentNumber']));
  add('Data.RecurringCustomerItemIDs', lists(['RecurringCustomerItemIDs']));
  add('Payment.ID', ids(['Payment', 'ID']));
  add('Payment.CustomerID', ids(['Payment', 'CustomerID']));
  add('Payment.DocumentID', ids(['Payment', 'DocumentID']));
  add('Payment.RecurringCustomerItemIDs', lists(['Payment', 'RecurringCustomerItemIDs']));
  add('Payment.PaymentMethod.CustomerID', ids(['Payment', 'PaymentMethod', 'CustomerID']));
  return out;
}

const is = <T>(r: Read<T>, value: T) => r.state === 'value' && r.value === value;
const isAbsent = (r: Read<unknown>) => r.state === 'absent';
const sameList = (r: Read<string[]>, ids: readonly string[]) =>
  r.state === 'value' && r.value.length === ids.length && r.value.every((x, i) => x === ids[i]);
/** Absent, or an explicit empty list. */
const namesNone = (r: Read<string[]>) => r.state === 'absent' || sameList(r, []);
/** A must-say-nothing field: absent, null, 0 or the empty string. */
const saysNothing = (v: unknown) => v === undefined || v === null || v === 0 || v === '';
const unknownKeys = (o: Record<string, unknown>, known: readonly string[]) => Object.keys(o).filter((k) => !known.includes(k));

export function judgeMoneyAnswer(data: unknown, endpoint: MoneyEndpoint, sent: SentMoneyCall): Judgement {
  const unclear = (why: string): Judgement => ({ verdict: 'unclear', why });
  if (!isObject(data)) return unclear('Success without Data');
  if (!isObject(data.Payment)) return unclear('Success without a readable Data.Payment');
  const pay = data.Payment;
  const method = pay.PaymentMethod;
  if (method !== undefined && method !== null && !isObject(method)) return unclear('Payment.PaymentMethod is unreadable');
  const pm: Record<string, unknown> = isObject(method) ? method : {};

  // Closed world: every field is one this endpoint's schema has.
  const extra = [
    ...unknownKeys(data, DATA_FIELDS[endpoint]).map((k) => `Data.${k}`),
    ...unknownKeys(pay, PAYMENT_FIELDS).map((k) => `Payment.${k}`),
    ...unknownKeys(pm, METHOD_FIELDS).map((k) => `Payment.PaymentMethod.${k}`),
  ];
  if (extra.length > 0) return unclear(`fields this endpoint does not return: ${extra.join(', ')}`);
  const speaking = METHOD_SAYS_NOTHING.filter((k) => !saysNothing(pm[k]));
  if (speaking.length > 0) return unclear(`the payment method names ${speaking.join(', ')}`);

  const f = {
    'Payment.ID': readId(pay.ID),
    'Payment.CustomerID': readId(pay.CustomerID),
    'Payment.Date': readString(pay.Date),
    'Payment.ValidPayment': readBool(pay.ValidPayment),
    'Payment.Status': readString(pay.Status),
    'Payment.StatusDescription': readString(pay.StatusDescription),
    'Payment.Amount': readAmount(pay.Amount),
    'Payment.Currency': readEnum(pay.Currency, DOCUMENT_CURRENCY),
    'Payment.AuthNumber': readString(pay.AuthNumber),
    'Payment.FirstPaymentAmount': readAmount(pay.FirstPaymentAmount),
    'Payment.NonFirstPaymentAmount': readAmount(pay.NonFirstPaymentAmount),
    'Payment.RecurringCustomerItemIDs': readIdList(pay.RecurringCustomerItemIDs),
    'Payment.ExternalIdentifier': readString(pay.ExternalIdentifier),
    'Payment.DocumentID': readId(pay.DocumentID),
    'PaymentMethod.ID': readId(pm.ID),
    'PaymentMethod.CustomerID': readId(pm.CustomerID),
    'PaymentMethod.CreditCard_LastDigits': readString(pm.CreditCard_LastDigits),
    'PaymentMethod.CreditCard_ExpirationMonth': readInt(pm.CreditCard_ExpirationMonth),
    'PaymentMethod.CreditCard_ExpirationYear': readInt(pm.CreditCard_ExpirationYear),
    'PaymentMethod.CreditCard_CitizenID': readString(pm.CreditCard_CitizenID),
    'PaymentMethod.CreditCard_CardMask': readString(pm.CreditCard_CardMask),
    'PaymentMethod.CreditCard_Token': readString(pm.CreditCard_Token),
    'PaymentMethod.Type': readEnum(pm.Type, PAYMENT_METHOD_TYPE),
    'Data.CustomerID': readId(data.CustomerID),
    'Data.DocumentID': readId(data.DocumentID),
    'Data.DocumentNumber': readId(data.DocumentNumber),
    'Data.DocumentDownloadURL': readString(data.DocumentDownloadURL),
    'Data.RecurringCustomerItemIDs': readIdList(data.RecurringCustomerItemIDs),
  };

  // What every clear answer, ok or rejected, must show.
  const unreadable = Object.entries(f).filter(([, r]) => r.state === 'unreadable').map(([k]) => k);
  if (unreadable.length > 0) return unclear(`unreadable ${unreadable.join(', ')}`);
  if (f['Payment.ID'].state !== 'value') return unclear('the payment has no id');
  const paymentId = f['Payment.ID'].value;
  const at = `payment ${paymentId}`;
  if (!is(f['Payment.Amount'], sent.amount.amountMinor)) return unclear(`${at}: Amount is not the ${sent.amount.amountMinor} minor units sent`);
  if (!is(f['Payment.Currency'], sent.amount.currency)) return unclear(`${at}: Currency is not the ${sent.amount.currency} sent`);
  // No instalments were asked for: the first instalment is the whole amount or unstated, and there is no other.
  const first = f['Payment.FirstPaymentAmount'];
  if ((!isAbsent(first) && !is(first, sent.amount.amountMinor)) || !isAbsent(f['Payment.NonFirstPaymentAmount'])) {
    return unclear(`${at} is split into instalments`);
  }
  const customers = new Set(
    [f['Data.CustomerID'], f['Payment.CustomerID'], f['PaymentMethod.CustomerID']].flatMap((r) => (r.state === 'value' ? [r.value] : []))
  );
  if (customers.size > 1) return unclear(`${at} names customers ${[...customers].join(', ')}`);
  const type = f['PaymentMethod.Type'];
  if (!isAbsent(type) && !is(type, 'credit_card')) return unclear(`${at}: the payment method is not a credit card`);
  const token = f['PaymentMethod.CreditCard_Token'];
  if (!isAbsent(token) && !is(token, sent.card.token)) return unclear(`${at} names another card token`);
  const month = f['PaymentMethod.CreditCard_ExpirationMonth'];
  const year = f['PaymentMethod.CreditCard_ExpirationYear'];
  if ((!isAbsent(month) && !is(month, sent.card.expirationMonth)) || (!isAbsent(year) && !is(year, sent.card.expirationYear))) {
    return unclear(`${at} names another card expiry`);
  }
  const citizen = f['PaymentMethod.CreditCard_CitizenID'];
  if (!isAbsent(citizen) && !(sent.card.citizenId !== undefined && is(citizen, sent.card.citizenId))) {
    return unclear(`${at} names another card holder id`);
  }

  const documents = new Set(
    [f['Data.DocumentID'], f['Payment.DocumentID']].flatMap((r) => (r.state === 'value' ? [r.value] : []))
  );
  if (documents.size > 1) return unclear(`${at} names documents ${[...documents].join(', ')}`);

  const valid = f['Payment.ValidPayment'];
  const onPayment = f['Payment.RecurringCustomerItemIDs'];
  const created = f['Data.RecurringCustomerItemIDs'];

  if (is(valid, false)) {
    // A clean decline: nothing approved, documented or created, as far as the answer can say.
    const clean =
      isAbsent(f['Payment.AuthNumber']) &&
      documents.size === 0 &&
      isAbsent(f['Data.DocumentNumber']) &&
      isAbsent(f['Data.DocumentDownloadURL']) &&
      namesNone(onPayment) &&
      (endpoint === 'charge' || sameList(created, []));
    return clean ? { verdict: 'rejected' } : unclear(`${at} is declined, but the answer shows an approval, a document or a standing order`);
  }
  if (!is(valid, true)) return unclear(`${at} has no ValidPayment`);
  // A valid payment must show positively that it is a card payment of one customer.
  if (!is(type, 'credit_card')) return unclear(`${at} does not state a credit card payment method`);
  const [customerId] = [...customers];
  if (customerId === undefined) return unclear(`${at} names no customer`);
  const [documentId = null] = [...documents];

  if (endpoint === 'charge') {
    // swagger `Typed.Payment.RecurringCustomerItemIDs`: "Relevant only for payments originating
    // from recurring payments": a one-off charge names none.
    if (!namesNone(onPayment)) return unclear(`${at} names standing orders`);
    return { verdict: 'ok', paymentId, customerId, documentId, recurringItemId: null };
  }
  if (created.state !== 'value' || created.value.length !== 1) {
    return unclear(`standing orders created: ${created.state === 'value' ? created.value.length : 'not stated'}`);
  }
  const one = created.value[0]!;
  if (!isAbsent(onPayment) && !sameList(onPayment, [one])) return unclear(`${at} names other standing orders than the answer (${one})`);
  return { verdict: 'ok', paymentId, customerId, documentId, recurringItemId: one };
}
