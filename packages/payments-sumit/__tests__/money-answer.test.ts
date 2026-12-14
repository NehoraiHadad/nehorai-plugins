// The judgement of a money answer (src/token/answer.ts) and the transport's single send, as
// review round 8 found them: each case below once produced ok, rejected or not_sent wrongly.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { SumitTokenPayments, type ChargeWithTokenParams } from '../src/index.js';
import { hasDuplicateKeys } from '../src/token/transport.js';
import { isExactNumber, parseStrict } from '../src/token/json.js';
import { SUMIT_TOKEN_ENDPOINTS } from '../src/index.js';
import { LIVE_TOKEN, liveDeclinedCharge, liveMissingExpiry } from './fixtures/sumit-live.js';
import {
  PURCHASE_AMOUNT,
  chargeData,
  declinedChargeData,
  declinedPayment,
  declinedRecurringData,
  envelope,
  recurringChargeData,
  recurringItem,
  recurringListData,
  validPayment,
  validRecurringPayment,
} from './fixtures/sumit-token.js';

const purchase: ChargeWithTokenParams = {
  reference: 'sc:pack:op-1',
  customer: { externalIdentifier: 'user-1', name: 'Dana' },
  card: { token: 'tok-1', expirationMonth: 7, expirationYear: 2029 },
  amount: PURCHASE_AMOUNT,
  item: { name: 'Credit pack' },
};

/** A fetch that answers with this text and status, and counts calls. */
function answering(text: string, status = 200) {
  let calls = 0;
  const f = (async (_url: string, init: RequestInit) => {
    calls++;
    await new Response(init.body).text();
    return new Response(text, { status });
  }) as unknown as typeof fetch;
  return { fetch: f, calls: () => calls };
}
const json = (v: unknown) => JSON.stringify(v);
const client = (f: typeof fetch) => new SumitTokenPayments({ companyId: 1, apiKey: 'k', fetch: f });
const charge = async (data: unknown, status = 200) => client(answering(json(envelope(data)), status).fetch).chargeWithToken(purchase);
const subscribe = async (data: unknown) => client(answering(json(envelope(data))).fetch).subscribeWithToken(purchase);
const kind = (r: { ok: boolean; error?: { kind: string } }) => (r.ok ? 'ok' : r.error!.kind);

describe('each field is compared on its own', () => {
  it.each([
    ['another amount, no currency', { Amount: 12, Currency: null }],
    ['no amount, another currency', { Amount: undefined, Currency: 1 }],
    ['amount 0, another currency', { Amount: 0, Currency: 1 }],
    ['no amount', { Amount: undefined }],
    ['no currency', { Currency: undefined }],
  ])('a decline with %s is unclear, on both money calls', async (_c, change) => {
    expect(kind(await charge({ ...declinedChargeData(), Payment: { ...declinedPayment, ...change } }))).toBe('unknown_outcome');
    expect(kind(await subscribe({ ...declinedRecurringData([]), Payment: { ...declinedPayment, ...change } }))).toBe('unknown_outcome');
  });

  it.each([
    ['another token', { CreditCard_Token: 'OTHER' }],
    ['another expiry year', { CreditCard_ExpirationYear: 2027 }],
    ['another expiry month', { CreditCard_ExpirationMonth: 8 }],
    ['an unreadable token', { CreditCard_Token: 42 }],
  ])('a payment that names %s is unclear, valid or declined', async (_c, change) => {
    const pm = { ...validPayment.PaymentMethod, ...change };
    expect(kind(await charge(chargeData({ ...validPayment, PaymentMethod: pm })))).toBe('unknown_outcome');
    expect(kind(await charge({ ...declinedChargeData(), Payment: { ...declinedPayment, PaymentMethod: pm } }))).toBe('unknown_outcome');
  });

  it('the same token and expiry as sent are ok', async () => {
    const pm = { ...validPayment.PaymentMethod, CreditCard_Token: 'tok-1', CreditCard_ExpirationMonth: 7, CreditCard_ExpirationYear: 2029 };
    expect(kind(await charge(chargeData({ ...validPayment, PaymentMethod: pm })))).toBe('ok');
  });

  it.each([{}, 42, ['x'], true])('an unreadable DocumentDownloadURL (%j) on a decline is unclear', async (url) => {
    expect(kind(await charge({ ...declinedChargeData(), DocumentDownloadURL: url }))).toBe('unknown_outcome');
  });

  it.each([
    ['null', null],
    ['absent', undefined],
    ['0', 0],
  ])('a document id that is %s reads as no document', async (_c, v) => {
    expect(kind(await charge({ ...declinedChargeData(), DocumentID: v, DocumentNumber: v }))).toBe('rejected');
  });

  it('a one-off decline whose payment names a standing order is unclear', async () => {
    expect(kind(await charge({ ...declinedChargeData(), Payment: { ...declinedPayment, RecurringCustomerItemIDs: [500000001] } }))).toBe('unknown_outcome');
  });

  it('a subscribe decline whose payment names a standing order is unclear, even with an empty list', async () => {
    expect(kind(await subscribe({ ...declinedRecurringData([]), Payment: { ...declinedPayment, RecurringCustomerItemIDs: [500000001] } }))).toBe('unknown_outcome');
  });

  it('a standing order with a first payment that has no ValidPayment is unclear', async () => {
    expect(kind(await subscribe(recurringChargeData({ ...validRecurringPayment, ValidPayment: undefined }, [500000001])))).toBe('unknown_outcome');
  });

  it('a payment that names more standing orders than the answer is unclear', async () => {
    expect(kind(await subscribe(recurringChargeData({ ...validRecurringPayment, RecurringCustomerItemIDs: [500000001, 500000002] }, [500000001])))).toBe('unknown_outcome');
  });
});

describe('a Success is final only when clean', () => {
  it.each([
    ['TechnicalErrorDetails', { TechnicalErrorDetails: 'Processing failed' }],
    ['UserErrorMessage', { UserErrorMessage: 'Something went wrong' }],
    ['a non-string message', { TechnicalErrorDetails: { code: 1 } }],
  ])('Success with %s is unclear for a charge and unavailable for a lookup', async (_c, extra) => {
    const r = await client(answering(json({ ...envelope(chargeData()), ...extra })).fetch).chargeWithToken(purchase);
    expect(kind(r)).toBe('unknown_outcome');
    const look = await client(answering(json({ ...envelope(recurringListData([recurringItem()])), ...extra })).fetch).findRecurringByReference('sc:sub:op-1', {
      externalIdentifier: 'user-1',
    });
    expect(kind(look)).toBe('unavailable');
  });

  it('a body that names a key twice is unclear, whichever value would win', async () => {
    const twice = '{"Status":0,"UserErrorMessage":null,"TechnicalErrorDetails":null,"Data":{"Payment":{"ID":1,"ValidPayment":false,"ValidPayment":true}}}';
    expect(kind(await client(answering(twice).fetch).chargeWithToken(purchase))).toBe('unknown_outcome');
    const items = `{"Status":0,"Data":{"RecurringItems":[${json(recurringItem())}],"RecurringItems":[]}}`;
    expect(kind(await client(answering(items).fetch).findRecurringByReference('sc:sub:op-1', { externalIdentifier: 'user-1' }))).toBe('unavailable');
  });

  it('hasDuplicateKeys reads strings, escapes and nesting', () => {
    expect(hasDuplicateKeys('{"a":1,"b":{"a":2}}')).toBe(false);
    expect(hasDuplicateKeys('{"a":"x\\"a\\"","b":["a","a"]}')).toBe(false);
    expect(hasDuplicateKeys('[{"a":1},{"a":2}]')).toBe(false);
    expect(hasDuplicateKeys('{"a":1,"a":2}')).toBe(true);
    expect(hasDuplicateKeys('{"x":{"b":1,"c":[1,{"d":1,"d":2}]}}')).toBe(true);
    expect(hasDuplicateKeys('{"\\u0061":1,"a":2}')).toBe(true);
  });

  it('HTTP 201 with a success body is unclear', async () => {
    expect(kind(await charge(chargeData(), 201))).toBe('unknown_outcome');
  });
});

describe('evidence keeps every readable id, whatever made the answer unclear', () => {
  const evidenceOf = async (text: string, status = 200) => {
    const r = await client(answering(text, status).fetch).chargeWithToken(purchase);
    return r.ok ? undefined : r.error.evidence;
  };

  it('a BusinessError with a payment and a document', async () => {
    const body = json({ Status: 1, UserErrorMessage: 'x', TechnicalErrorDetails: null, Data: chargeData() });
    expect(await evidenceOf(body)).toMatchObject({ 'Payment.ID': '900000001', 'Data.DocumentID': '600000001' });
  });

  it('HTTP 202 with the same body', async () => {
    expect(await evidenceOf(json(envelope(chargeData())), 202)).toMatchObject({ 'Payment.ID': '900000001', 'Data.DocumentID': '600000001' });
  });

  it('a list with an unreadable id keeps the readable one', async () => {
    const data = recurringChargeData({ ...validRecurringPayment, RecurringCustomerItemIDs: [7, 'x'] }, [7]);
    const r = await client(answering(json(envelope(data))).fetch).subscribeWithToken(purchase);
    expect(r.ok ? undefined : r.error.evidence).toMatchObject({ 'Payment.RecurringCustomerItemIDs': '7', 'Data.RecurringCustomerItemIDs': '7' });
  });

  it('conflicting customers are all kept, by source', async () => {
    const pay = { ...validPayment, PaymentMethod: { ...validPayment.PaymentMethod, CustomerID: 9 } };
    expect(await evidenceOf(json(envelope(chargeData(pay))))).toMatchObject({ 'Data.CustomerID': '800000001', 'Payment.PaymentMethod.CustomerID': '9' });
  });

  it('never carries card data', async () => {
    const pay = { ...validPayment, Amount: 1, PaymentMethod: { ...validPayment.PaymentMethod, CreditCard_Token: 'tok-1' } };
    expect(json(await evidenceOf(json(envelope(chargeData(pay)))))).not.toContain('tok-1');
  });
});

describe('not_sent needs every error in the chain to agree', () => {
  const failing = (e: unknown) => (async () => Promise.reject(e)) as unknown as typeof fetch;
  const err = (code: string, syscall?: string, extra: object = {}) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}), ...extra });

  it.each([
    ['a refused connect caused by a reset', Object.assign(new TypeError('fetch failed'), { cause: err('ECONNREFUSED', 'connect', { cause: err('ECONNRESET', 'read') }) })],
    [
      'refused attempts caused by a reset',
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new AggregateError([err('ECONNREFUSED', 'connect'), err('ECONNREFUSED', 'connect')]), { code: 'ECONNREFUSED', cause: err('ECONNRESET', 'read') }),
      }),
    ],
    [
      'refused attempts under an outer reset without a system call',
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new AggregateError([err('ECONNREFUSED', 'connect')]), { code: 'ECONNRESET' }),
      }),
    ],
  ])('%s is unknown_outcome', async (_c, e) => {
    expect(kind(await client(failing(e)).chargeWithToken(purchase))).toBe('unknown_outcome');
  });

  it('a refused connect wrapped by fetch, with nothing else, is not_sent', async () => {
    const e = Object.assign(new TypeError('fetch failed'), { cause: err('ECONNREFUSED', 'connect') });
    expect(kind(await client(failing(e)).chargeWithToken(purchase))).toBe('not_sent');
  });
});

// Node's fetch (undici) sends a buffered body again after HTTP 421; checked on Node 22.19 with
// this server. The transport's one-shot body must reach the server once, and the 421 must
// reach the caller.
describe('the request is sent once, by the real fetch', () => {
  it('a 421 answer is not followed by a second POST', async () => {
    let posts = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        posts++;
        res.writeHead(posts === 1 ? 421 : 200, { 'content-type': 'application/json' }).end(json(envelope(chargeData())));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const c = new SumitTokenPayments({ companyId: 1, apiKey: 'k', baseUrl: `http://127.0.0.1:${port}` });
      const r = await c.chargeWithToken(purchase);
      expect(posts).toBe(1);
      expect(r).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', httpStatus: 421 } });
    } finally {
      server.close();
    }
  });
});

// Review round 9: every field of the answer has a role (src/token/answer.ts). Each case below
// once produced ok or rejected.
const decline = (change: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({ ...declinedChargeData(), ...data, Payment: { ...declinedPayment, ...change } });
const declineSub = (change: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({ ...declinedRecurringData([]), ...data, Payment: { ...declinedPayment, ...change } });
const okCharge = (change: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({ ...chargeData({ ...validPayment, ...change }), ...data });
const okSub = (change: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({ ...recurringChargeData({ ...validRecurringPayment, ...change }, [500000001]), ...data });

describe('a field the endpoint does not return makes the answer unclear (additionalProperties: false)', () => {
  it('a charge answer that names standing orders is unclear, valid or declined', async () => {
    expect(kind(await charge(okCharge({}, { RecurringCustomerItemIDs: [7] })))).toBe('unknown_outcome');
    expect(kind(await charge(decline({}, { RecurringCustomerItemIDs: [7] })))).toBe('unknown_outcome');
    expect(kind(await charge(decline({}, { RecurringCustomerItemIDs: [] })))).toBe('unknown_outcome');
  });

  it('a standing-order answer that names a document number is unclear, valid or declined', async () => {
    expect(kind(await subscribe(okSub({}, { DocumentNumber: 9 })))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub({}, { DocumentNumber: 9 })))).toBe('unknown_outcome');
  });

  it.each([
    ['Data', (d: Record<string, unknown>) => ({ ...d, Extra: 1 })],
    ['Payment', (d: Record<string, unknown>) => ({ ...d, Payment: { ...(d.Payment as object), Extra: 1 } })],
    ['PaymentMethod', (d: Record<string, unknown>) => ({ ...d, Payment: { ...(d.Payment as object), PaymentMethod: { ...validPayment.PaymentMethod, Extra: 1 } } })],
  ])('an unknown field in %s is unclear, valid or declined, on both calls', async (_w, add) => {
    expect(kind(await charge(add(okCharge())))).toBe('unknown_outcome');
    expect(kind(await charge(add(decline())))).toBe('unknown_outcome');
    expect(kind(await subscribe(add(okSub())))).toBe('unknown_outcome');
    expect(kind(await subscribe(add(declineSub())))).toBe('unknown_outcome');
  });
});

describe('a valid payment must show a card payment of one customer', () => {
  it('a payment with no customer and no payment method is unclear', async () => {
    const minimal = { Payment: { ID: 1, ValidPayment: true, Amount: 49.9, Currency: 0 } };
    expect(kind(await charge(minimal))).toBe('unknown_outcome');
    expect(kind(await subscribe({ ...minimal, RecurringCustomerItemIDs: [58] }))).toBe('unknown_outcome');
  });

  it('a payment method without Type is unclear; with the card Type it is ok', async () => {
    const { Type: _t, ...noType } = validPayment.PaymentMethod;
    expect(kind(await charge(okCharge({ PaymentMethod: noType })))).toBe('unknown_outcome');
    expect(kind(await subscribe(okSub({ PaymentMethod: noType })))).toBe('unknown_outcome');
    expect(kind(await charge(okCharge()))).toBe('ok');
    expect(kind(await subscribe(okSub()))).toBe('ok');
  });

  it('a valid payment whose only customer id is on the payment method is ok', async () => {
    const r = await charge({ Payment: { ...validPayment, CustomerID: null }, DocumentID: 600000001 });
    expect(r).toMatchObject({ ok: true, value: { customerId: '800000001' } });
  });

  it.each([
    ['direct-debit details', { DirectDebit_Bank: 12, DirectDebit_Account: 33 }],
    ['the direct-debit type', { Type: 2 }],
    ['a card number', { CreditCard_Number: '4580000000000000' }],
    ['a CVV', { CreditCard_CVV: '123' }],
    ['another holder id', { CreditCard_CitizenID: '000000018' }],
  ])('a payment method with %s is unclear, valid or declined, on both calls', async (_c, change) => {
    const pm = { ...validPayment.PaymentMethod, ...change };
    expect(kind(await charge(okCharge({ PaymentMethod: pm })))).toBe('unknown_outcome');
    expect(kind(await charge(decline({ PaymentMethod: pm })))).toBe('unknown_outcome');
    expect(kind(await subscribe(okSub({ PaymentMethod: pm })))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub({ PaymentMethod: pm })))).toBe('unknown_outcome');
  });

  it('the holder id sent may come back', async () => {
    const r = await client(answering(json(envelope(okCharge({ PaymentMethod: { ...validPayment.PaymentMethod, CreditCard_CitizenID: '000000018' } })))).fetch)
      .chargeWithToken({ ...purchase, card: { ...purchase.card, citizenId: '000000018' } });
    expect(kind(r)).toBe('ok');
  });

  it.each([
    ['another token', { CreditCard_Token: 'OTHER' }],
    ['another expiry year', { CreditCard_ExpirationYear: 2027 }],
    ['another expiry month', { CreditCard_ExpirationMonth: 8 }],
  ])('a standing order whose payment names %s is unclear, valid or declined', async (_c, change) => {
    const pm = { ...validPayment.PaymentMethod, ...change };
    expect(kind(await subscribe(okSub({ PaymentMethod: pm })))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub({ PaymentMethod: pm })))).toBe('unknown_outcome');
  });
});

describe('a clean decline approved and split nothing', () => {
  it('a decline with an authorization number is unclear, on both calls', async () => {
    expect(kind(await charge(decline({ AuthNumber: '0123456' })))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub({ AuthNumber: '0123456' })))).toBe('unknown_outcome');
    expect(kind(await charge(decline()))).toBe('rejected');
    expect(kind(await subscribe(declineSub()))).toBe('rejected');
  });

  it('a decline of the right amount in another currency is unclear', async () => {
    expect(kind(await charge(decline({ Currency: 1 })))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub({ Currency: 1 })))).toBe('unknown_outcome');
  });

  it.each([
    ['split in two', { FirstPaymentAmount: 20, NonFirstPaymentAmount: 29.9 }],
    ['a later instalment only', { NonFirstPaymentAmount: 29.9 }],
    ['a first instalment smaller than the amount', { FirstPaymentAmount: 20 }],
    ['an unreadable first instalment', { FirstPaymentAmount: 'x' }],
  ])('instalments (%s) are unclear, valid or declined, on both calls', async (_c, change) => {
    expect(kind(await charge(okCharge(change)))).toBe('unknown_outcome');
    expect(kind(await charge(decline(change)))).toBe('unknown_outcome');
    expect(kind(await subscribe(okSub(change)))).toBe('unknown_outcome');
    expect(kind(await subscribe(declineSub(change)))).toBe('unknown_outcome');
  });

  it('a first instalment equal to the whole amount is a single payment', async () => {
    expect(kind(await charge(okCharge({ FirstPaymentAmount: 49.9 })))).toBe('ok');
  });

  it('a standing-order decline that names a standing order on its payment is unclear', async () => {
    expect(kind(await subscribe(declineSub({ RecurringCustomerItemIDs: [7] })))).toBe('unknown_outcome');
    expect(kind(await subscribe({ ...declinedRecurringData([7]), DocumentID: null }))).toBe('unknown_outcome');
  });
});

describe('the answer is checked against what was sent, not the defaults', () => {
  it.each([
    ['USD', 1, 1250, 12.5],
    ['EUR', 2, 99999, 999.99],
  ] as const)('a %s purchase sends its own amount and currency, and is ok only on its own answer', async (currency, code, minor, major) => {
    const sent: { body: Record<string, unknown> }[] = [];
    const answer = okCharge({ Amount: major, Currency: code });
    const f = (async (_u: string, init: RequestInit) => {
      sent.push({ body: JSON.parse(await new Response(init.body).text()) });
      return new Response(json(envelope(answer)));
    }) as unknown as typeof fetch;
    const r = await client(f).chargeWithToken({ ...purchase, amount: { amountMinor: minor, currency } });
    expect(kind(r)).toBe('ok');
    expect(sent[0].body.Items).toMatchObject([{ UnitPrice: major, Currency: currency }]);
    expect(kind(await charge(answer))).toBe('unknown_outcome');
  });

  it('the purchase is read once: a getter that changes cannot send what was not checked', async () => {
    const sent: { body: Record<string, unknown> }[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      sent.push({ body: JSON.parse(await new Response(init.body).text()) });
      return new Response(json(envelope(okCharge())));
    }) as unknown as typeof fetch;
    let reads = 0;
    const p = { ...purchase, get amount() { return ++reads === 1 ? PURCHASE_AMOUNT : { amountMinor: 10 ** 12, currency: 'ILS' as const }; } };
    const r = await client(f).chargeWithToken(p);
    expect(reads).toBe(1);
    expect(kind(r)).toBe('ok');
    expect(sent[0].body.Items).toMatchObject([{ UnitPrice: 49.9, Currency: 'ILS' }]);
  });

  it('a change to the caller\'s card while the call is pending changes neither the request nor the judgement', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const sent: { body: Record<string, unknown> }[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      sent.push({ body: JSON.parse(await new Response(init.body).text()) });
      await gate;
      return new Response(json(envelope(okCharge({ PaymentMethod: { ...validPayment.PaymentMethod, CreditCard_Token: 'tok-1', CreditCard_ExpirationYear: 2029 } }))));
    }) as unknown as typeof fetch;
    const card = { ...purchase.card };
    const pending = client(f).chargeWithToken({ ...purchase, card });
    card.token = 'CHANGED';
    card.expirationYear = 2031;
    release();
    expect(kind(await pending)).toBe('ok');
    expect(sent[0].body.PaymentMethod).toMatchObject({ CreditCard_Token: 'tok-1', CreditCard_ExpirationYear: 2029 });
  });
});

describe('round 9 transport cases', () => {
  it('a body that names a key twice is unclear even when every other field is a clean success', async () => {
    const text = json(envelope(okCharge())).replace('"ValidPayment":true', '"ValidPayment":true,"ValidPayment":true');
    expect(kind(await client(answering(text).fetch).chargeWithToken(purchase))).toBe('unknown_outcome');
  });

  it('an unreadable DocumentDownloadURL on a valid payment is unclear', async () => {
    expect(kind(await charge(okCharge({}, { DocumentDownloadURL: 42 })))).toBe('unknown_outcome');
  });

  it('the evidence names every id of the answer, keyed by where it was read', async () => {
    const r = await charge(okCharge({ AuthNumber: null }, { Extra: 1 }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    if (r.ok) return;
    expect(r.error.evidence).toEqual({
      'Data.CustomerID': '800000001',
      'Data.DocumentID': '600000001',
      'Data.DocumentNumber': '40001',
      'Payment.ID': '900000001',
      'Payment.CustomerID': '800000001',
      'Payment.PaymentMethod.CustomerID': '800000001',
    });
  });
});

describe('the body is read strictly (src/token/json.ts)', () => {
  it.each([
    ['49.9', true], ['49.90', true], ['4.99e1', true], ['0', true], ['-0', true], ['1e2', true], ['900000001', true],
    ['9007199254740993', false], ['1.00000000000000001', false], ['1e-999', false], ['1e400', false], ['900000001.00000001', false],
  ])('%s is exact: %s', (literal, exact) => {
    expect(isExactNumber(literal)).toBe(exact);
  });

  it('keeps every occurrence of a key named twice, and says so', () => {
    const p = parseStrict('{"a":{"ID":71},"a":{"ID":72},"b":[1,{"c":2}]}');
    expect(p.duplicateKey).toBe(true);
    expect(p.lossyNumber).toBe(false);
    expect(p.value).toEqual(JSON.parse('{"a":{"ID":71},"a":{"ID":72},"b":[1,{"c":2}]}'));
  });

  it.each([
    ['a payment id that is not the integer it rounds to', (t: string) => t.replace('"ID":900000001', '"ID":900000001.00000001')],
    ['a Status that underflows to 0', (t: string) => t.replace('"Status":0', '"Status":1e-999')],
    ['an amount with a digit past double precision', (t: string) => t.replace('"Amount":49.9', '"Amount":49.900000000000000001')],
  ])('%s makes a success unclear', async (_c, edit) => {
    const text = edit(json(envelope(okCharge())));
    expect(text).not.toBe(json(envelope(okCharge())));
    expect(kind(await client(answering(text).fetch).chargeWithToken(purchase))).toBe('unknown_outcome');
  });

  it('a body that names Payment twice keeps both payments as evidence', async () => {
    const one = json(okCharge({ ID: 71 }).Payment);
    const two = json(okCharge({ ID: 72 }).Payment);
    const text = json(envelope(okCharge())).replace(/"Payment":\{.*?"RecurringCustomerItemIDs":null\}/, `"Payment":${one},"Payment":${two}`);
    const r = await client(answering(text).fetch).chargeWithToken(purchase);
    expect(r).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Payment.ID': '71,72' } } });
  });

  it.each([401, 403])('HTTP %i naming a payment is unclear, with the evidence; naming none it is unauthorized', async (status) => {
    const named = await client(answering(json(envelope(okCharge())), status).fetch).chargeWithToken(purchase);
    expect(named).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', httpStatus: status, evidence: { 'Payment.ID': '900000001', 'Data.DocumentID': '600000001' } } });
    const bare = await client(answering('Unauthorized', status).fetch).chargeWithToken(purchase);
    expect(bare).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
    expect(await client(answering(json(envelope(okCharge())), status).fetch).findPaymentByReference('sc:x', { from: new Date(0), to: new Date(1) })).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
  });
});

describe('the call itself', () => {
  it('a request that never answers is given up at timeoutMs, as unclear', async () => {
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const started = Date.now();
    const r = await new SumitTokenPayments({ companyId: 1, apiKey: 'k', fetch: f, timeoutMs: 30 }).chargeWithToken(purchase);
    expect(kind(r)).toBe('unknown_outcome');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('the endpoints cannot be changed at run time', () => {
    expect(Object.isFrozen(SUMIT_TOKEN_ENDPOINTS)).toBe(true);
    expect(() => {
      (SUMIT_TOKEN_ENDPOINTS as { CHARGE: string }).CHARGE = SUMIT_TOKEN_ENDPOINTS.RECURRING_CHARGE;
    }).toThrow(TypeError);
  });
});

// Answers recorded from SUMIT's test organization (fixtures/sumit-live.ts).
describe('recorded SUMIT answers', () => {
  const live = { ...purchase, amount: { amountMinor: 100, currency: 'ILS' as const }, card: { token: LIVE_TOKEN, expirationMonth: 5, expirationYear: 2031 } };
  const send = (body: unknown) => client(answering(json(body)).fetch).chargeWithToken(live);

  it('a recorded issuer decline is a clean decline', async () => {
    expect(await send(liveDeclinedCharge)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it('the same decline with a document on the payment, or another card, is unclear', async () => {
    const d = liveDeclinedCharge.Data;
    expect(kind(await send({ ...liveDeclinedCharge, Data: { ...d, Payment: { ...d.Payment, DocumentID: 600000001 } } }))).toBe('unknown_outcome');
    expect(kind(await send({ ...liveDeclinedCharge, Data: { ...d, Payment: { ...d.Payment, PaymentMethod: { ...d.Payment.PaymentMethod, CreditCard_Token: 'OTHER' } } } }))).toBe('unknown_outcome');
  });

  it('a valid payment naming two documents is unclear; naming the same one twice is ok', async () => {
    expect(kind(await charge(okCharge({ DocumentID: 600000002 })))).toBe('unknown_outcome');
    expect(await charge(okCharge({ DocumentID: 600000001 }))).toMatchObject({ ok: true, value: { documentId: '600000001' } });
    expect(await charge({ ...okCharge({ DocumentID: 600000001 }), DocumentID: null })).toMatchObject({ ok: true, value: { documentId: '600000001' } });
  });

  it('the recorded refusal of a token without expiry is unknown_outcome (a BusinessError on a money call)', async () => {
    expect(kind(await send(liveMissingExpiry))).toBe('unknown_outcome');
  });
});
