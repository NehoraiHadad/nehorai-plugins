// The judgement of a money answer (src/token/answer.ts) and the transport's single send, as
// review round 8 found them: each case below once produced ok, rejected or not_sent wrongly.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { SumitTokenPayments, type ChargeWithTokenParams } from '../src/index.js';
import { hasDuplicateKeys } from '../src/token/transport.js';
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
