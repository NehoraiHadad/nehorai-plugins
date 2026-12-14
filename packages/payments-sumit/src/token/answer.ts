/**
 * Judging the answer to one money call (`/billing/payments/charge/`, `/billing/recurring/charge/`).
 *
 * The judgement is positive. `ok` and `rejected` each list what must be present, readable and
 * equal to what was sent; an answer that meets neither list is `unclear`, whatever it lacks or
 * adds. So a field the lists do not name cannot turn an unclear answer into a clear one, and one
 * field missing cannot hide what another says: each field is compared on its own.
 *
 * Fields read (swagger `Payments_Charge_Response` / `Recurring_Charge_Response`, and the
 * `Typed.Payment` and `Typed.PaymentMethod` inside): Data.CustomerID, DocumentID, DocumentNumber
 * (charge), DocumentDownloadURL, RecurringCustomerItemIDs (recurring); Payment.ID, CustomerID,
 * ValidPayment, Amount, Currency, RecurringCustomerItemIDs; PaymentMethod.Type, CustomerID,
 * CreditCard_Token, CreditCard_ExpirationMonth, CreditCard_ExpirationYear.
 *
 * UNVERIFIED (docs/sandbox-checklist.md): that the returned CreditCard_Token is the token sent
 * (today another token is unclear); that a decline reports its Amount and Currency (today a
 * decline without them is unclear); that "none" is null, 0 or absent (all read the same).
 */
import type { SumitMoney } from './types.js';
import {
  ABSENT,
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
  card: { token: string; expirationMonth: number; expirationYear: number };
}

export type MoneyEndpoint = 'charge' | 'recurring';

export type Judgement =
  | { verdict: 'ok'; paymentId: string; customerId: string | null; documentId: string | null; recurringItemId: string | null }
  | { verdict: 'rejected' }
  | { verdict: 'unclear'; why: string };

/**
 * The ids a money answer names, keyed by where they were read, for `ProviderError.evidence`.
 * Every readable id is kept, whatever else in the answer is unreadable. Card data never is.
 */
export function moneyEvidence(data: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: string, v: unknown) => {
    const id = idOrNull(v);
    if (id !== null) out[key] = id;
  };
  const putList = (key: string, v: unknown) => {
    const ids = readableIds(v);
    if (ids.length > 0) out[key] = ids.join(',');
  };
  if (!isObject(data)) return out;
  put('Data.CustomerID', data.CustomerID);
  put('Data.DocumentID', data.DocumentID);
  put('Data.DocumentNumber', data.DocumentNumber);
  putList('Data.RecurringCustomerItemIDs', data.RecurringCustomerItemIDs);
  const pay = data.Payment;
  if (isObject(pay)) {
    put('Payment.ID', pay.ID);
    put('Payment.CustomerID', pay.CustomerID);
    putList('Payment.RecurringCustomerItemIDs', pay.RecurringCustomerItemIDs);
    if (isObject(pay.PaymentMethod)) put('Payment.PaymentMethod.CustomerID', pay.PaymentMethod.CustomerID);
  }
  return out;
}

const is = <T>(r: Read<T>, value: T) => r.state === 'value' && r.value === value;
const isAbsent = (r: Read<unknown>) => r.state === 'absent';
const sameList = (r: Read<string[]>, ids: readonly string[]) =>
  r.state === 'value' && r.value.length === ids.length && r.value.every((x, i) => x === ids[i]);
/** Absent, or an explicit empty list. */
const namesNone = (r: Read<string[]>) => r.state === 'absent' || sameList(r, []);

export function judgeMoneyAnswer(data: unknown, endpoint: MoneyEndpoint, sent: SentMoneyCall): Judgement {
  const unclear = (why: string): Judgement => ({ verdict: 'unclear', why });
  if (!isObject(data)) return unclear('Success without Data');
  if (!isObject(data.Payment)) return unclear('Success without a readable Data.Payment');
  const pay = data.Payment;
  const method = pay.PaymentMethod;
  if (method !== undefined && method !== null && !isObject(method)) return unclear('Payment.PaymentMethod is unreadable');
  const pm = isObject(method) ? method : {};

  const f = {
    'Payment.ID': readId(pay.ID),
    'Payment.ValidPayment': readBool(pay.ValidPayment),
    'Payment.Amount': readAmount(pay.Amount),
    'Payment.Currency': readEnum(pay.Currency, DOCUMENT_CURRENCY),
    'Payment.CustomerID': readId(pay.CustomerID),
    'Payment.RecurringCustomerItemIDs': readIdList(pay.RecurringCustomerItemIDs),
    'Payment.PaymentMethod.Type': readEnum(pm.Type, PAYMENT_METHOD_TYPE),
    'Payment.PaymentMethod.CustomerID': readId(pm.CustomerID),
    'Payment.PaymentMethod.CreditCard_Token': readString(pm.CreditCard_Token),
    'Payment.PaymentMethod.CreditCard_ExpirationMonth': readInt(pm.CreditCard_ExpirationMonth),
    'Payment.PaymentMethod.CreditCard_ExpirationYear': readInt(pm.CreditCard_ExpirationYear),
    'Data.CustomerID': readId(data.CustomerID),
    'Data.DocumentID': readId(data.DocumentID),
    'Data.DocumentNumber': endpoint === 'charge' ? readId(data.DocumentNumber) : ABSENT,
    'Data.DocumentDownloadURL': readString(data.DocumentDownloadURL),
    'Data.RecurringCustomerItemIDs': endpoint === 'recurring' ? readIdList(data.RecurringCustomerItemIDs) : ABSENT,
  };

  // Facts every clear answer, ok or rejected, must show.
  const unreadable = Object.entries(f).filter(([, r]) => r.state === 'unreadable').map(([k]) => k);
  if (unreadable.length > 0) return unclear(`unreadable ${unreadable.join(', ')}`);
  if (f['Payment.ID'].state !== 'value') return unclear('the payment has no id');
  const paymentId = f['Payment.ID'].value;
  if (!is(f['Payment.Amount'], sent.amount.amountMinor)) return unclear(`payment ${paymentId}: Amount is not the ${sent.amount.amountMinor} minor units sent`);
  if (!is(f['Payment.Currency'], sent.amount.currency)) return unclear(`payment ${paymentId}: Currency is not the ${sent.amount.currency} sent`);
  const customers = new Set(
    [f['Data.CustomerID'], f['Payment.CustomerID'], f['Payment.PaymentMethod.CustomerID']].flatMap((r) => (r.state === 'value' ? [r.value] : []))
  );
  if (customers.size > 1) return unclear(`it names customers ${[...customers].join(', ')}`);
  const type = f['Payment.PaymentMethod.Type'];
  if (!isAbsent(type) && !is(type, 'credit_card')) return unclear('the payment method is not a credit card');
  const token = f['Payment.PaymentMethod.CreditCard_Token'];
  if (!isAbsent(token) && !is(token, sent.card.token)) return unclear('the payment names another card token');
  const month = f['Payment.PaymentMethod.CreditCard_ExpirationMonth'];
  const year = f['Payment.PaymentMethod.CreditCard_ExpirationYear'];
  if ((!isAbsent(month) && !is(month, sent.card.expirationMonth)) || (!isAbsent(year) && !is(year, sent.card.expirationYear))) {
    return unclear('the payment names another card expiry');
  }

  const valid = f['Payment.ValidPayment'];
  const onPayment = f['Payment.RecurringCustomerItemIDs'];
  const created = f['Data.RecurringCustomerItemIDs'];
  const customerId = customers.size === 1 ? [...customers][0] : null;
  const documentId = f['Data.DocumentID'].state === 'value' ? f['Data.DocumentID'].value : null;

  if (is(valid, false)) {
    // A clean decline: nothing was created, as far as the answer can say.
    const nothingCreated =
      isAbsent(f['Data.DocumentID']) &&
      isAbsent(f['Data.DocumentNumber']) &&
      isAbsent(f['Data.DocumentDownloadURL']) &&
      namesNone(onPayment) &&
      (endpoint === 'charge' || sameList(created, []));
    return nothingCreated ? { verdict: 'rejected' } : unclear(`payment ${paymentId} is declined but something may have been created`);
  }
  if (!is(valid, true)) return unclear(`payment ${paymentId} has no ValidPayment`);

  if (endpoint === 'charge') {
    // swagger `Typed.Payment.RecurringCustomerItemIDs`: "Relevant only for payments originating
    // from recurring payments": a one-off charge names none.
    if (!namesNone(onPayment)) return unclear(`payment ${paymentId} names standing orders`);
    return { verdict: 'ok', paymentId, customerId, documentId, recurringItemId: null };
  }
  if (created.state !== 'value' || created.value.length !== 1) {
    return unclear(`standing orders: ${created.state === 'value' ? created.value.length : created.state}`);
  }
  const one = created.value[0];
  if (!isAbsent(onPayment) && !sameList(onPayment, [one])) return unclear(`the payment names other standing orders than the answer (${one})`);
  return { verdict: 'ok', paymentId, customerId, documentId, recurringItemId: one };
}
