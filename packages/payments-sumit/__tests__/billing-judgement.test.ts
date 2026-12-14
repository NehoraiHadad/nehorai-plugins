/**
 * The judgement's edges, one test per way an answer could otherwise be misread (independent
 * review, round 1 of the billing flow). Each fails on the code before its fix.
 */
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { SumitBilling, checkoutOutcome } from '../src/index.js';
import { parseStrict } from '../src/billing/json.js';
import { provablyNotSent } from '../src/billing/transport.js';
import {
  AMOUNT,
  CUSTOMER_ID,
  METHOD_ID,
  REFERENCE,
  declinedTodayData,
  envelope,
  laterStartData,
  listData,
  pagePayment,
  recurringItem,
  recurringListData,
  todayData,
  validPagePayment,
} from './fixtures/sumit-billing.js';
import { liveBeginRedirect } from './fixtures/sumit-live.js';

type Answer = unknown | { status: number; body: string } | { throws: () => unknown };

function client(...answers: Answer[]) {
  const sent: string[] = [];
  let n = 0;
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(await new Response(init.body).text());
    const a = answers[n++];
    if (a && typeof a === 'object' && 'throws' in a) throw (a as { throws: () => unknown }).throws();
    if (a && typeof a === 'object' && 'status' in a && 'body' in a) return new Response((a as { body: string }).body, { status: (a as { status: number }).status });
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  }) as unknown as typeof globalThis.fetch;
  return { sent, billing: new SumitBilling({ companyId: 7, apiKey: 'key', fetch }) };
}

const tomorrowPlusOne = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
const subscription = (dateStart?: string) => ({
  reference: 'sc:sub-1',
  customerId: CUSTOMER_ID,
  paymentMethodId: METHOD_ID,
  amount: AMOUNT,
  item: { name: 'Monthly plan' },
  ...(dateStart ? { dateStart } : {}),
});
const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') };
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' });

async function outcome(...pages: unknown[]) {
  const r = await client(...pages).billing.findPaymentsByReference(REFERENCE, window);
  if (!r.ok) throw new Error(`read failed: ${r.error.message}`);
  return { listing: r.value, outcome: checkoutOutcome(r.value, AMOUNT) };
}
const page = (rows: unknown[], next = false) => envelope(listData(rows, next));
const filler = (from: number, n = 1000) => Array.from({ length: n }, (_, i) => pagePayment({ ID: from + i, ExternalIdentifier: 'sc:other' }));

describe('not_sent is proven only by fetch’s own error', () => {
  it('a TypeError with another message, around a refused connect, may have followed a send', () => {
    expect(provablyNotSent(new TypeError('fetch failed', { cause: refused() }))).toBe(true);
    expect(provablyNotSent(new TypeError('timed out after sending', { cause: refused() }))).toBe(false);
  });

  it('a real refused connect, through the real fetch, is not_sent: one address, and every address of localhost', async () => {
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    for (const host of ['127.0.0.1', 'localhost']) {
      const billing = new SumitBilling({ companyId: 7, apiKey: 'key', baseUrl: `http://${host}:${port}` });
      const res = await billing.subscribeOnSavedMethod(subscription(tomorrowPlusOne()));
      expect(res, host).toMatchObject({ ok: false, error: { kind: 'not_sent', providerCode: 'ECONNREFUSED' } });
    }
  });

  it('objects that only inherit from the error prototypes prove nothing', () => {
    const fakeAggregate = Object.assign(Object.create(AggregateError.prototype), { errors: [refused()] });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: fakeAggregate }))).toBe(false);
    const fakeTypeError = Object.assign(Object.create(TypeError.prototype), { message: 'fetch failed', cause: refused() });
    expect(provablyNotSent(fakeTypeError)).toBe(false);
    const fakeAttempt = Object.assign(Object.create(Error.prototype), { code: 'ECONNREFUSED', syscall: 'connect' });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: fakeAttempt }))).toBe(false);
  });

  it('a mutation returns unknown_outcome whatever is thrown, a Proxy or an object with no string form included', async () => {
    const trap = new Proxy(new Error('x'), {
      getOwnPropertyDescriptor() {
        throw new Error('trap');
      },
      get() {
        throw new Error('trap');
      },
      has() {
        throw new Error('trap');
      },
    });
    for (const thrown of [Object.create(null), { toString: null }, trap]) {
      const res = await client({ throws: () => thrown }).billing.subscribeOnSavedMethod(subscription(tomorrowPlusOne()));
      expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
  });
});

describe('a decline is clean only in the form recorded live', () => {
  const today = subscription();
  const decline = (payment: Record<string, unknown>) => ({ ...declinedTodayData(), Payment: pagePayment({ ID: 2756991004, ExternalIdentifier: null, ...payment }) });

  it('the recorded form is rejected', async () => {
    expect(await client(envelope(decline({}))).billing.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'rejected', providerCode: '003' } });
  });

  it('a description that is not the recorded form, or a status that is not an issuer code, is unclear', async () => {
    for (const p of [
      { Status: null, StatusDescription: 'מאושר' },
      { Status: '003', StatusDescription: 'Approved' },
      { Status: 'Approved' },
      { Status: '003', StatusDescription: ' (קוד 004)' },
      { Status: null, StatusDescription: null },
    ]) {
      expect(await client(envelope(decline(p))).billing.subscribeOnSavedMethod(today), JSON.stringify(p)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
  });
});

describe('checkoutOutcome', () => {
  it('a declined attempt that shows an approval keeps the outcome open', async () => {
    const shady = pagePayment({ ID: 11, Status: '000', AuthNumber: '123', DocumentID: 9 });
    expect((await outcome(page([shady]))).outcome.status).toBe('unknown');
    expect((await outcome(page([shady, validPagePayment()]))).outcome.status).toBe('unknown');
  });

  it('a payment of a standing order is not the page payment, even with our reference', async () => {
    expect((await outcome(page([validPagePayment({ RecurringCustomerItemIDs: [77] })]))).outcome.status).toBe('unknown');
  });

  it('the same payment listed on two pages is not a double charge, and the listing is not whole', async () => {
    const paid = validPagePayment();
    const { listing, outcome: o } = await outcome(page([...filler(10, 999), paid], true), page([paid]));
    expect(listing.attempts).toHaveLength(1);
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a page longer than 1000 rows is not a whole listing', async () => {
    const { listing, outcome: o } = await outcome(page(filler(10, 1001)));
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a valid payment whose reference is not one we could have sent may be ours', async () => {
    for (const ExternalIdentifier of ['   ', `${REFERENCE} `, REFERENCE.toUpperCase(), 'x\u0000']) {
      const o = (await outcome(page([validPagePayment({ ExternalIdentifier })]))).outcome;
      expect(o.status, JSON.stringify(ExternalIdentifier)).toBe('unknown');
    }
    expect((await outcome(page([validPagePayment({ ExternalIdentifier: 'sc:other' })]))).outcome.status).toBe('not_paid');
  });

  it('what a later page failure leaves is kept: two valid attempts read are still a double charge', async () => {
    const two = [validPagePayment({ ID: 1 }), validPagePayment({ ID: 2 })];
    const { listing, outcome: o } = await outcome(page([...two, ...filler(10, 998)], true), { status: 500, body: 'down' });
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('paid_more_than_once');
  });

  it('a payment in a currency we do not sell in is read, and is a wrong amount', async () => {
    const { listing, outcome: o } = await outcome(page([validPagePayment({ Currency: 5 })]));
    expect(listing.unreadable).toBe(0);
    expect(o).toMatchObject({ status: 'paid_wrong_amount', payments: [{ amount: { amountMinor: 100, currency: 'GBP' } }] });
  });

  it('a currency code the swagger does not list is unreadable', async () => {
    expect((await outcome(page([validPagePayment({ Currency: 7 })]))).listing.unreadable).toBe(1);
  });
});

describe('subscribeOnSavedMethod', () => {
  it('the answer must name the customer sent: the swagger makes CustomerID a non-nullable int64', async () => {
    for (const CustomerID of [null, 0, 5]) {
      const res = await client(envelope({ ...laterStartData(), CustomerID })).billing.subscribeOnSavedMethod(subscription(tomorrowPlusOne()));
      expect(res, String(CustomerID)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
  });

  it('a start date that is not after today is refused before sending', async () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const d of ['2000-01-01', today]) {
      const c = client(envelope(laterStartData()));
      expect(await c.billing.subscribeOnSavedMethod(subscription(d))).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
      expect(c.sent).toHaveLength(0);
    }
  });

  it('evidence names every id anywhere in the body, nested ones included', async () => {
    const body = JSON.stringify(envelope({ Payment: { PaymentMethod: { CustomerID: 1 } } })).replace('"CustomerID":1', '"CustomerID":9007199254740993');
    const res = await client({ status: 500, body }).billing.subscribeOnSavedMethod(subscription(tomorrowPlusOne()));
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Data.Payment.PaymentMethod.CustomerID': '9007199254740993' } } });
  });

  it('a charge today on another method, or of a field in the wrong form, is unclear', async () => {
    const bad = [todayData(2756991001, { PaymentMethod: { ...(pagePayment().PaymentMethod as object), DirectDebit_Bank: '' } }), todayData(2756991001, { Date: '2026-12-14T10:00:00+99:99' })];
    for (const data of bad) {
      expect(await client(envelope(data)).billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
  });
});

describe('cancelRecurring', () => {
  it('an unexpected answer carries its ids as evidence, and a 403 that shows a charge is not a plain refusal', async () => {
    const data = { Payment: { ValidPayment: true, ID: 5 } };
    const cancel = { customerId: CUSTOMER_ID, recurringItemId: '1' };
    expect(await client(envelope(data)).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Data.Payment.ID': '5' } } });
    expect(await client({ status: 403, body: JSON.stringify(envelope(data)) }).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});

describe('findRecurringByReference', () => {
  it('an item whose listed fields are not in their documented form cannot be read', async () => {
    const odd = { ...recurringItem(7, 'sc:sub-1'), Item: { ID: 'invalid', Name: 15 } };
    const r = await client(envelope(recurringListData([odd]))).billing.findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID });
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });
});

describe('beginCheckout', () => {
  const checkout = {
    reference: REFERENCE,
    customer: { externalIdentifier: 'u', name: 'Dana' },
    items: [{ name: 'Credits', unitAmountMinor: 100 }],
    currency: 'ILS' as const,
    redirectUrl: 'http://localhost:3000/return',
    expirationHours: 1,
    saveCard: false,
  };

  it("SUMIT's page must be https, even when our return URL is local", async () => {
    expect(await client(liveBeginRedirect).billing.beginCheckout(checkout)).toMatchObject({ ok: true });
    expect(await client(envelope({ RedirectURL: 'http://localhost:3000/x' })).billing.beginCheckout(checkout)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });

  it('the items are counted after they are copied', async () => {
    const tricky = [{ name: 'x', unitAmountMinor: 100 }];
    Object.defineProperty(tricky, Symbol.iterator, { value: function* () {} });
    const c = client(liveBeginRedirect);
    const res = await c.billing.beginCheckout({ ...checkout, items: tricky });
    expect(res).toMatchObject({ ok: true, value: { amount: { amountMinor: 100 } } });
    expect(JSON.parse(c.sent[0]!).Items).toHaveLength(1);
  });

  it('a reference with surrounding spaces is refused', async () => {
    expect(await client().billing.beginCheckout({ ...checkout, reference: ' sc:1' })).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });
});

describe('the strict reader', () => {
  it('reads a 10 000 000 character string and a 1 000 000 digit number', () => {
    const s = 'x'.repeat(10_000_000);
    expect(() => parseStrict(JSON.stringify({ TechnicalErrorDetails: s, Data: { RecurringCustomerItemIDs: [1] } }))).not.toThrow();
    expect(() => parseStrict(`{"a":"\\\\\\"${'y'.repeat(1000)}\\\\","n":1${'0'.repeat(1_000_000)}}`)).not.toThrow();
  });
});
