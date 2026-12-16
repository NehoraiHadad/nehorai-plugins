/**
 * The judgement's edges, one test per way an answer could otherwise be misread (independent
 * review, round 1 of the billing flow). Each fails on the code before its fix.
 */
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { SUMIT_BILLING_ENDPOINTS, SumitBilling, checkoutOutcome } from '../src/index.js';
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
  listedForm,
  pagePayment,
  recurringItem,
  recurringListData,
  standingOrderPayment,
  todayData,
  validPagePayment,
} from './fixtures/sumit-billing.js';
import { liveBeginRedirect } from './fixtures/sumit-live.js';

type Answer = unknown | { status: number; body: string } | { throws: () => unknown };

/**
 * Answers each call with the next one. Listed payments are given whole: a listing answers with
 * their listed form, and payments/get then answers with the whole one, as SUMIT does.
 */
function client(...answers: Answer[]) {
  const sent: string[] = [];
  let n = 0;
  type Listing = { Data?: { Payments?: unknown[] } };
  const rows = answers.flatMap((a) => ((a as Listing | null)?.Data?.Payments as Array<{ ID?: unknown }>) ?? []);
  const fetch = (async (url: string, init: RequestInit) => {
    const body = await new Response(init.body).text();
    sent.push(body);
    if (rows.length > 0 && url.endsWith(SUMIT_BILLING_ENDPOINTS.GET_PAYMENT)) {
      return new Response(JSON.stringify(envelope({ Payment: rows.find((r) => r?.ID === JSON.parse(body).PaymentID) })));
    }
    const given = answers[n++];
    const listing = given as Listing | null;
    const a = Array.isArray(listing?.Data?.Payments) ? { ...listing, Data: { ...listing.Data, Payments: listing.Data.Payments.map(listedForm) } } : given;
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
  const decline = (payment: Record<string, unknown>) => ({ ...declinedTodayData(), Payment: pagePayment({ ID: 2756991004, Date: new Date().toISOString(), ExternalIdentifier: null, ...payment }) });

  it('the recorded form is rejected', async () => {
    expect(await client(envelope(decline({}))).billing.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'rejected', providerCode: '003' } });
  });

  it('a declined create whose payment names an order cannot prove rejection (not recorded)', async () => {
    const result = await client(envelope(decline({ RecurringCustomerItemIDs: [77] }))).billing.subscribeOnSavedMethod(today);
    expect(result).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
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
    expect(listing.attempts.map((p) => p.paymentId)).toEqual(['2756990001', '2756990001']);
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a page longer than 1000 rows is not a whole listing', async () => {
    const { listing, outcome: o } = await outcome(page(filler(10, 1001)));
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a valid payment whose reference is blank, or ours in another form, may be ours', async () => {
    for (const ExternalIdentifier of ['   ', `${REFERENCE} `, REFERENCE.toUpperCase()]) {
      const o = (await outcome(page([validPagePayment({ ExternalIdentifier })]))).outcome;
      expect(o.status, JSON.stringify(ExternalIdentifier)).toBe('unknown');
    }
    for (const ExternalIdentifier of ['sc:other', 'x\u0000']) {
      expect((await outcome(page([validPagePayment({ ExternalIdentifier })]))).outcome.status, JSON.stringify(ExternalIdentifier)).toBe('not_paid');
    }
  });

  it('what a later page failure leaves is kept: two valid attempts read stay candidates, undecided', async () => {
    // The page never read may hold another version of either: no money outcome on them.
    const two = [validPagePayment({ ID: 1 }), validPagePayment({ ID: 2 })];
    const { listing, outcome: o } = await outcome(page([...two, ...filler(10, 998)], true), { status: 500, body: 'down' });
    expect(listing.complete).toBe(false);
    expect(o).toMatchObject({ status: 'unknown' });
    expect((o as { candidates: Array<{ paymentId: string }> }).candidates.map((p) => p.paymentId)).toEqual(['1', '2']);
  });

  it('a payment in a currency we do not sell in is read, and is a wrong amount', async () => {
    const { listing, outcome: o } = await outcome(page([validPagePayment({ Currency: 5 })]));
    expect(listing.unread).toHaveLength(0);
    expect(o).toMatchObject({ status: 'paid_wrong_amount', payments: [{ amount: { amountMinor: 100, currency: 'GBP' } }] });
  });

  it('a currency code the swagger does not list is unreadable', async () => {
    expect((await outcome(page([validPagePayment({ Currency: 7 })]))).listing.unread).toHaveLength(1);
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

describe('round 2: every variant of a contradiction keeps the outcome open', () => {
  it('a valid payment in a decline’s form is not an approval', async () => {
    expect((await outcome(page([pagePayment({ ValidPayment: true })]))).outcome.status).toBe('unknown');
    const res = await client(envelope(todayData(2756991001, { Status: '003', StatusDescription: ' (קוד 003)', AuthNumber: null }))).billing.subscribeOnSavedMethod(subscription());
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a contradicted decline without our reference may be ours', async () => {
    const shady = pagePayment({ ExternalIdentifier: null, Status: '000', AuthNumber: '123', DocumentID: 11 });
    expect((await outcome(page([shady]))).outcome.status).toBe('unknown');
    expect((await outcome(page([shady, validPagePayment()]))).outcome.status).toBe('unknown');
  });

  it('an empty page after one that promised more is not a whole listing', async () => {
    const { listing, outcome: o } = await outcome(page(filler(10), true), page([]));
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a payment without its non-nullable CustomerID or DocumentID cannot be read', async () => {
    for (const change of [{ CustomerID: null }, { CustomerID: 0 }, { DocumentID: null }]) {
      expect((await outcome(page([validPagePayment(change)]))).listing.unread, JSON.stringify(change)).toHaveLength(1);
    }
  });

  it('a payment dated outside the window, or a charge not dated around the call, is not this one', async () => {
    expect((await outcome(page([validPagePayment({ Date: '2001-01-01T00:00:00Z' })]))).outcome.status).toBe('unknown');
    const old = todayData(7, { Date: '2001-01-01T00:00:00Z' });
    expect(await client(envelope({ ...old, RecurringCustomerItemIDs: [7] })).billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    const other = todayData(7, { ExternalIdentifier: 'other-checkout' });
    expect(await client(envelope({ ...other, RecurringCustomerItemIDs: [7] })).billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a reference with a control character like NEXT LINE may be ours, and is refused as input', async () => {
    expect((await outcome(page([validPagePayment({ ExternalIdentifier: `${REFERENCE}\u0085` })]))).outcome.status).toBe('unknown');
    expect(await client().billing.findPaymentsByReference(`${REFERENCE}\u0085`, window)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });

  it('a payment listed twice keeps both versions, and differing versions keep the outcome open', async () => {
    const declined = pagePayment({ ID: 1 });
    const { listing, outcome: o } = await outcome(page([declined, validPagePayment({ ID: 2 }), ...filler(10, 998)], true), page([validPagePayment({ ID: 1 })]));
    expect(listing.attempts.filter((p) => p.paymentId === '1').map((p) => p.validPayment)).toEqual([false, true]);
    expect(o).toMatchObject({ status: 'unknown', reason: expect.stringContaining('another version of it') });
    expect((o as { candidates: Array<{ paymentId: string }> }).candidates.map((p) => p.paymentId)).toEqual(['1', '2', '1']);
  });

  it('a window Date whose getTime is overridden is read by its real time', async () => {
    const from = new Date('2026-12-14T00:00:00Z');
    Object.defineProperty(from, 'getTime', { value: () => Date.parse('2026-12-16T00:00:00Z') });
    const c = client(page([]));
    await c.billing.findPaymentsByReference(REFERENCE, { from, to: window.to });
    expect(JSON.parse(c.sent[0]!).Date_From).toBe('2026-12-14T00:00:00.000Z');
  });
});

describe('round 2: a sent mutation is never misread as refused or not sent', () => {
  it('a getter for cause, or for a code, disproves not_sent', () => {
    const refusedWithGetterCause = refused();
    Object.defineProperty(refusedWithGetterCause, 'cause', { get: () => Object.assign(new Error('read'), { code: 'ECONNRESET', syscall: 'read' }) });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: refusedWithGetterCause }))).toBe(false);
    const agg = new AggregateError([refused()]);
    Object.defineProperty(agg, 'code', { get: () => 'ECONNREFUSED' });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: agg }))).toBe(false);
  });

  it('an attempt list that lies about its length is read in full', () => {
    const errors = [refused(), Object.assign(new Error('read'), { code: 'ECONNRESET', syscall: 'read' })];
    const lying = new Proxy(errors, { get: (t, k) => (k === 'length' ? 1 : Reflect.get(t, k)) });
    const agg = new AggregateError([]);
    Object.defineProperty(agg, 'errors', { value: lying });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: agg }))).toBe(false);
  });

  it('a 403 whose body says Success, is cut short, or cannot be read is unknown_outcome; a plain 403 is unauthorized', async () => {
    const cancel = { customerId: CUSTOMER_ID, recurringItemId: '1' };
    for (const body of ['{"Status":0,"Data":{}}', '{"Status":0,"Data":{"Payment":{"ID":9007199254740993,"ValidPayment":true},']) {
      expect(await client({ status: 403, body }).billing.cancelRecurring(cancel), body).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
    expect(await client({ status: 403, body: 'Forbidden' }).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
    expect(await client({ status: 403, body: '{"Status":1,"UserErrorMessage":"bad key","TechnicalErrorDetails":null,"Data":null}' }).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
    const unreadable = (async () => {
      const r = new Response('x', { status: 403 });
      Object.defineProperty(r, 'text', { value: () => Promise.reject(new Error('lost')) });
      return r;
    }) as unknown as typeof fetch;
    expect(await new SumitBilling({ companyId: 7, apiKey: 'key', fetch: unreadable }).cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a response whose status cannot be read still returns a result', async () => {
    const broken = new Response('{}');
    Object.defineProperty(broken, 'status', {
      get() {
        throw new Error('lost status');
      },
    });
    const fetch = (async () => broken) as unknown as typeof globalThis.fetch;
    expect(await new SumitBilling({ companyId: 7, apiKey: 'key', fetch }).cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' })).toMatchObject({
      ok: false,
      error: { kind: 'unknown_outcome' },
    });
  });
});

describe('round 2: inputs and readings', () => {
  it('an Array subclass with an empty iterator still sends its line', async () => {
    class Empty extends Array {
      override *[Symbol.iterator](): ArrayIterator<never> {}
    }
    const items = Empty.of({ name: 'Credits', unitAmountMinor: 99 } as never) as unknown as Array<{ name: string; unitAmountMinor: number }>;
    const c = client(liveBeginRedirect);
    const res = await c.billing.beginCheckout({
      reference: REFERENCE,
      customer: { externalIdentifier: 'u', name: 'Dana' },
      items,
      currency: 'ILS',
      redirectUrl: 'https://app.test/r',
      expirationHours: 1,
      saveCard: false,
    });
    expect(res).toMatchObject({ ok: true, value: { amount: { amountMinor: 99 } } });
    expect(JSON.parse(c.sent[0]!).Items).toHaveLength(1);
  });

  it('a standing order item whose enum or int64 fields are out of form cannot be read', async () => {
    for (const change of [{ Currency: 7 }, { SearchMode: 1000 }, { Duration_Months: 0.5 }, { Duration_Days: 1e30 }]) {
      const item = { ...recurringItem(7, 'sc:sub-1', 1), Item: { ID: 5, Name: 'x', ...change } };
      const r = await client(envelope(recurringListData([item]))).billing.findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID });
      expect(r, JSON.stringify(change)).toMatchObject({ ok: true, value: { status: 'unknown' } });
    }
  });

  it('a large amount SUMIT reports is read, beyond what this adapter sells', async () => {
    const { outcome: o } = await outcome(page([validPagePayment({ Amount: 100000001 })]));
    expect(o).toMatchObject({ status: 'paid_wrong_amount' });
  });

  it('evidence paths stay apart, and an id named like a citizen’s is still an id', async () => {
    const body = '{"Status":2,"UserErrorMessage":"x","TechnicalErrorDetails":null,"Data":{"X":{"ID":1},"X.ID":2,"CitizenPaymentID":4,"CreditCard_CitizenID":5}}';
    const res = await client(body).billing.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' });
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Data.X.ID': '1', 'Data."X.ID"': '2', 'Data.CitizenPaymentID': '4' } } });
    expect(JSON.stringify(res)).not.toContain('CreditCard_CitizenID');
  });
});

describe('round 3: a payment is approved only in one form, decided in one place', () => {
  it('an authorization number of spaces is none', async () => {
    expect((await outcome(page([validPagePayment({ AuthNumber: '  ' })]))).outcome.status).toBe('unknown');
    const res = await client(envelope(todayData(2756991001, { AuthNumber: '  ' }))).billing.subscribeOnSavedMethod(subscription());
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a valid 000 payment that describes a decline is not approved, on the page or in a charge; a standing order’s is not the page’s', async () => {
    const declineText = { StatusDescription: ' (קוד 003)' };
    expect((await outcome(page([validPagePayment(declineText)]))).outcome.status).toBe('unknown');
    const res = await client(envelope(todayData(2756991001, declineText))).billing.subscribeOnSavedMethod(subscription());
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect((await outcome(page([standingOrderPayment(declineText)]))).outcome.status).toBe('not_paid');
  });

  it('getPayment reports a payment that says two things as unknown, never succeeded', async () => {
    const res = await client(envelope({ Payment: pagePayment({ ValidPayment: true }) })).billing.getPayment('2756977053');
    expect(res).toMatchObject({ ok: true, value: { validPayment: true, status: 'unknown' } });
  });
});

describe('round 3: dates, customers and references', () => {
  it('a charge dated after the answer arrived is not this charge', async () => {
    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    const res = await client(envelope(todayData(2756991001, { Date: future }))).billing.subscribeOnSavedMethod(subscription());
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a payment a fraction of a millisecond after the window is outside it', async () => {
    expect((await outcome(page([validPagePayment({ Date: '2026-12-16T00:00:00.0009Z' })]))).outcome.status).toBe('unknown');
    expect((await outcome(page([validPagePayment({ Date: '2026-12-16T00:00:00.0000Z' })]))).outcome.status).toBe('paid');
  });

  it('a reference outside printable ASCII is refused, so a payment carrying one is not ours', async () => {
    expect(await client().billing.findPaymentsByReference('straße', window)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect((await outcome(page([validPagePayment({ ExternalIdentifier: 'STRAßE' })]))).outcome.status).toBe('not_paid');
  });

  it('attempts for two customers, or for another customer than expected, are not judged', async () => {
    const declined = pagePayment();
    const otherCustomer = validPagePayment({ CustomerID: 99 });
    delete (otherCustomer.PaymentMethod as Record<string, unknown>).CustomerID;
    expect((await outcome(page([declined, otherCustomer]))).outcome.status).toBe('unknown');
    const { listing } = await outcome(page([validPagePayment()]));
    expect(checkoutOutcome(listing, AMOUNT, { customerId: '99' }).status).toBe('unknown');
    expect(checkoutOutcome(listing, AMOUNT, { customerId: listing.attempts[0]!.customerId! }).status).toBe('paid');
  });

  it('a double charge lists each payment once', async () => {
    // A complete listing holding one payment twice, in the same version.
    const { listing } = await outcome(page([validPagePayment({ ID: 1 }), validPagePayment({ ID: 2 })]));
    const o = checkoutOutcome({ ...listing, attempts: [...listing.attempts, listing.attempts[1]!] }, AMOUNT);
    expect(o).toMatchObject({ status: 'paid_more_than_once' });
    expect((o as { payments: Array<{ paymentId: string }> }).payments.map((p) => p.paymentId)).toEqual(['1', '2']);
  });

  it('a standing order whose Status is not a documented value cannot be read', async () => {
    const item = { ...recurringItem(7, 'sc:sub-1', 1), Status: 1.5 };
    const r = await client(envelope(recurringListData([item]))).billing.findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID });
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });
});

describe('round 3: what a custom fetch hands back', () => {
  it('an attempt list whose Proxy reports a shorter length proves nothing', () => {
    const errors = [refused(), Object.assign(new Error('read'), { code: 'ECONNRESET', syscall: 'read' })];
    const lying = new Proxy(errors, {
      getOwnPropertyDescriptor: (t, k) => (k === 'length' ? { value: 1, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)),
      get: (t, k) => (k === 'length' ? 1 : Reflect.get(t, k)),
    });
    const agg = new AggregateError([]);
    Object.defineProperty(agg, 'errors', { value: lying });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: agg }))).toBe(false);
  });

  it('items behind a Proxy are refused', async () => {
    const lines = [{ name: 'a', unitAmountMinor: 1 }, { name: 'b', unitAmountMinor: 999 }];
    const items = new Proxy(lines, { getOwnPropertyDescriptor: (t, k) => (k === 'length' ? { value: 1, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)) });
    const c = client(liveBeginRedirect);
    const res = await c.billing.beginCheckout({ reference: REFERENCE, customer: { externalIdentifier: 'u', name: 'Dana' }, items, currency: 'ILS', redirectUrl: 'https://app.test/r', expirationHours: 1, saveCard: false });
    expect(res).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(c.sent).toHaveLength(0);
  });

  const cancel = { customerId: CUSTOMER_ID, recurringItemId: '1' };
  const custom = (status: unknown, text: () => unknown) =>
    new SumitBilling({ companyId: 7, apiKey: 'key', fetch: (async () => ({ status, text: async () => text() })) as unknown as typeof fetch });

  it('a body that is not text returns a result', async () => {
    expect(await custom(403, () => Symbol('x')).cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a 403 whose body is another JSON value, or an error envelope carrying data, is not a refusal', async () => {
    for (const body of ['null', 'true', '{"Status":2,"UserErrorMessage":"x","TechnicalErrorDetails":null,"Data":{"RecurringCustomerItemIDs":["7"]}}']) {
      expect(await client({ status: 403, body }).billing.cancelRecurring(cancel), body).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
    expect(await client({ status: 403, body: '' }).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
  });

  it('a lost status keeps the evidence of the body', async () => {
    const res = await custom(Symbol('lost'), () => '{"Status":0,"Data":{"Payment":{"ID":7}}}').cancelRecurring(cancel);
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Data.Payment.ID': '7' } } });
  });

  it('ids inside a list keep their element', async () => {
    const res = await client('{"Status":2,"UserErrorMessage":"x","TechnicalErrorDetails":null,"Data":{"X":[{"ID":1},{"ID":2}],"RecurringCustomerItemIDs":[3,4]}}').billing.cancelRecurring(cancel);
    expect(res).toMatchObject({ ok: false, error: { evidence: { 'Data.X[0].ID': '1', 'Data.X[1].ID': '2', 'Data.RecurringCustomerItemIDs': '3,4' } } });
  });
});

describe('round 4: facts, values and messages', () => {
  it('a Proxy over the fetch error itself proves nothing', () => {
    const agg = new AggregateError([refused(), Object.assign(new Error('read'), { code: 'ECONNRESET', syscall: 'read' })]);
    const shownErrors = [refused()];
    // Looks like Node's own aggregate to every check that reads it: the tag says Error, `in` hides it.
    const shown = new Proxy(agg, {
      get: (t, k) => (k === Symbol.toStringTag ? 'Error' : k === 'errors' ? shownErrors : Reflect.get(t, k)),
      has: (t, k) => (k === Symbol.toStringTag ? false : Reflect.has(t, k)),
      getOwnPropertyDescriptor: (t, k) => (k === 'errors' ? { value: shownErrors, writable: true, enumerable: false, configurable: true } : Reflect.getOwnPropertyDescriptor(t, k)),
    });
    expect(Object.prototype.toString.call(shown)).toBe('[object Error]');
    expect(provablyNotSent(new TypeError('fetch failed', { cause: shown }))).toBe(false);
  });

  it('a fact whose status disagrees with its fields is not judged on it', async () => {
    const { listing } = await outcome(page([pagePayment()]));
    const lying = { ...listing, attempts: [{ ...listing.attempts[0]!, status: 'succeeded' as const }] };
    expect(checkoutOutcome(lying, AMOUNT).status).toBe('unknown');
    const { listing: paid } = await outcome(page([validPagePayment()]));
    expect(checkoutOutcome({ ...paid, attempts: [{ ...paid.attempts[0]!, status: 'failed' as const }] }, AMOUNT).status).toBe('unknown');
  });

  it('a listing that is not plain data is not judged', async () => {
    const { listing } = await outcome(page([validPagePayment({ ID: 1 }), validPagePayment({ ID: 2 })]));
    const attempts = new Proxy(listing.attempts, { get: (t, k) => (k === 'length' ? 1 : Reflect.get(t, k)) });
    expect(checkoutOutcome({ ...listing, attempts }, AMOUNT).status).toBe('unknown');
    const filtered = Object.assign([...listing.attempts], { filter: () => [] });
    expect(checkoutOutcome({ ...listing, attempts: filtered }, AMOUNT).status).toBe('unknown');
    expect(checkoutOutcome(listing, AMOUNT).status).toBe('paid_more_than_once');
  });

  it('a date with no offset names no instant', async () => {
    const zoneless = new Date(Date.now() + 12 * 3_600_000).toISOString().slice(0, 19);
    expect(await client(envelope(todayData(2756991001, { Date: zoneless }))).billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect((await outcome(page([validPagePayment({ Date: '2026-12-15T10:00:00' })]))).outcome.status).toBe('unknown');
  });

  it('a charge whose payment lists no standing order is not the one created', async () => {
    const res = await client(envelope(todayData(7, { RecurringCustomerItemIDs: [] }))).billing.subscribeOnSavedMethod(subscription());
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('the key never reaches a message', async () => {
    const key = 'sk-"secret\\key';
    const billing = (body: string) => new SumitBilling({ companyId: 7, apiKey: key, fetch: (async () => new Response(body)) as unknown as typeof fetch });
    const escaped = JSON.stringify(key).slice(1, -1);
    for (const body of [`{"Status":2,"UserErrorMessage":null,"TechnicalErrorDetails":"APIKey=${escaped}","Data":null}`, `${key}?`]) {
      const res = await billing(body).cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' });
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain('secret');
    }
  });

  it('a 403 refusal needs the whole envelope, and gateway text holding JSON is not one', async () => {
    const cancel = { customerId: CUSTOMER_ID, recurringItemId: '1' };
    for (const body of ['{"Status":2}', 'gateway: {"Status":0,"Data":{"Payment":{"ID":7}}}']) {
      expect(await client({ status: 403, body }).billing.cancelRecurring(cancel), body).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    }
    expect(await client({ status: 403, body: '{"Status":2,"UserErrorMessage":"bad key","TechnicalErrorDetails":null,"Data":null}' }).billing.cancelRecurring(cancel)).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
  });

  it('items whose length cannot be read are refused before anything is sent', async () => {
    const items = new Proxy([{ name: 'a', unitAmountMinor: 1 }], { getOwnPropertyDescriptor: () => { throw new Error('no'); }, get: () => { throw new Error('no'); } });
    const c = client(liveBeginRedirect);
    const res = await c.billing.beginCheckout({ reference: REFERENCE, customer: { externalIdentifier: 'u', name: 'Dana' }, items, currency: 'ILS', redirectUrl: 'https://app.test/r', expirationHours: 1, saveCard: false });
    expect(res).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(c.sent).toHaveLength(0);
  });

  it('evidence keeps every occurrence in order', async () => {
    const res = await client('{"Status":2,"UserErrorMessage":"x","TechnicalErrorDetails":null,"Data":{"RecurringCustomerItemIDs":[7,7,8]}}').billing.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' });
    expect(res).toMatchObject({ ok: false, error: { evidence: { 'Data.RecurringCustomerItemIDs': '7,7,8' } } });
  });
});

describe('round 5: one reading, plain facts, no key', () => {
  const reset = () => Object.assign(new Error('read'), { code: 'ECONNRESET', syscall: 'read' });

  it('an error that changes while it is described is decided on what it was', async () => {
    const e = new TypeError('fetch failed');
    (e as { cause?: unknown }).cause = new Proxy(reset(), {
      getOwnPropertyDescriptor(t, k) {
        (e as { cause?: unknown }).cause = refused();
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    const billing = new SumitBilling({ companyId: 7, apiKey: 'key', fetch: (async (_u: string, init: RequestInit) => { await new Response(init.body).text(); throw e; }) as unknown as typeof fetch });
    expect(await billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a socket error whose prototype is a Proxy proves nothing', () => {
    const sock = reset();
    Object.setPrototypeOf(sock, new Proxy(Error.prototype, { has(t, k) { Object.assign(sock, { code: 'ECONNREFUSED', syscall: 'connect' }); return Reflect.has(t, k); } }));
    expect(provablyNotSent(new TypeError('fetch failed', { cause: sock }))).toBe(false);
  });

  it('a fact whose authorization number is missing, undefined or hidden is not approved', async () => {
    const { listing } = await outcome(page([validPagePayment()]));
    const a = listing.attempts[0]!;
    const hidden = { ...a };
    Object.defineProperty(hidden, 'authNumber', { value: null, enumerable: false });
    for (const p of [{ ...a, authNumber: undefined }, hidden, (({ authNumber: _, ...rest }) => rest)(a)]) {
      expect(checkoutOutcome({ ...listing, attempts: [p as typeof a] }, AMOUNT).status).toBe('unknown');
    }
  });

  it('a listing with a hole is not judged, and the expected customer is read once', async () => {
    const { listing } = await outcome(page([validPagePayment()]));
    expect(checkoutOutcome({ ...listing, attempts: new Array(1) }, AMOUNT).status).toBe('unknown');
    let i = 0;
    const options = { get customerId() { return ++i === 1 ? listing.attempts[0]!.customerId! : '9'; } };
    // Read once: the outcome follows that one reading.
    expect(checkoutOutcome(listing, AMOUNT, options).status).toBe('paid');
    expect(i).toBe(1);
  });

  it('one payment listed with two references keeps the outcome open', async () => {
    const ours = validPagePayment({ ID: 1 });
    const { outcome: o } = await outcome(page([ours, ...filler(10, 999)], true), page([validPagePayment({ ID: 1, ExternalIdentifier: 'sc:other' })]));
    expect(o.status).toBe('unknown');
  });

  it('the key never reaches a message, whatever echoes it', async () => {
    const key = 'demo-secret';
    const billing = (data: unknown) => new SumitBilling({ companyId: 7, apiKey: key, fetch: (async (_u: string, init: RequestInit) => { await new Response(init.body).text(); return new Response(JSON.stringify(envelope(data))); }) as unknown as typeof fetch });
    const echoed = todayData(2756991001, { ExternalIdentifier: key });
    const res = await billing(echoed).subscribeOnSavedMethod(subscription());
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(key);
  });
});

describe('round 6', () => {
  it('a payment listed again under another reference keeps the outcome open, whatever its amount', async () => {
    const p = validPagePayment({ ID: 1, Amount: 2 });
    expect((await outcome(page([p, { ...p, ExternalIdentifier: 'sc:other' }]))).outcome.status).toBe('unknown');
    expect((await outcome(page([p, { ...p, ExternalIdentifier: 'sc:other' }, validPagePayment({ ID: 2 })]))).outcome.status).toBe('unknown');
  });

  it('the key is not in the evidence, nor in a reason', async () => {
    const key = 'demo-secret';
    const billing = (body: unknown) => new SumitBilling({ companyId: 7, apiKey: key, fetch: (async (_u: string, init: RequestInit) => { await new Response(init.body).text(); return new Response(JSON.stringify(body)); }) as unknown as typeof fetch });
    const res = await billing({ Status: 0, Data: { [key]: { ID: 7 } } }).cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(key);
    const listed = await billing(envelope(listData([validPagePayment({ StatusDescription: key })]))).findPaymentsByReference(REFERENCE, window);
    expect(listed.ok && checkoutOutcome(listed.value, AMOUNT)).toMatchObject({ status: 'unknown' });
    expect(JSON.stringify(listed.ok && checkoutOutcome(listed.value, AMOUNT).status === 'unknown' ? (checkoutOutcome(listed.value, AMOUNT) as { reason: string }).reason : '')).not.toContain(key);
  });

  it('a decline of a method that is not a card is not a clean decline', async () => {
    const data = declinedTodayData();
    (data.Payment as Record<string, unknown>).PaymentMethod = { ...((data.Payment as Record<string, unknown>).PaymentMethod as object), Type: 2 };
    expect(await client(envelope(data)).billing.subscribeOnSavedMethod(subscription())).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a 403 with a plain-text body is a refusal, whatever its first letter', async () => {
    for (const body of ['forbidden', '403 Forbidden', 'nope']) {
      expect(await client({ status: 403, body }).billing.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' }), body).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
    }
    expect(await client({ status: 403, body: 'tru' }).billing.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' })).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});

describe('round 7', () => {
  it('an unreadable version of a payment keeps the outcome open', async () => {
    const a = validPagePayment({ ID: 1, Amount: 2 });
    const b = { ...a, Amount: 1, DocumentID: null };
    expect((await outcome(page([a, b]))).outcome.status).toBe('unknown');
    expect((await outcome(page([a, b, validPagePayment({ ID: 2, DocumentID: 12 })]))).outcome.status).toBe('unknown');
    const { listing } = await outcome(page([a, b]));
    // b carries our reference: an attempt of ours that cannot be read shadows every payment.
    expect(listing).toMatchObject({ unread: [{ ours: 'maybe' }] });
  });

  it('a key that SUMIT echoes as its Status is not in the provider code', async () => {
    const key = '123456789012345678';
    const billing = new SumitBilling({ companyId: 7, apiKey: key, fetch: (async (_u: string, init: RequestInit) => { await new Response(init.body).text(); return new Response(`{"Status":${key},"Data":null}`); }) as unknown as typeof fetch });
    const res = await billing.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' });
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(JSON.stringify(res)).not.toContain(key);
  });

  it('an amount of 0 is a wrong amount, not a missing one', async () => {
    expect((await outcome(page([validPagePayment({ Amount: 0 })]))).outcome).toMatchObject({ status: 'paid_wrong_amount' });
  });
});

describe('round 9', () => {
  it('unreadable rows that share an id are an overlapping listing', async () => {
    const { listing, outcome: o } = await outcome(page([validPagePayment({ ID: 1, Amount: 2 }), { ID: 9, Amount: 1.001 }, { ID: 9, Amount: 1.002 }]));
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
  });

  it('a first instalment of 0 contradicts the amount', async () => {
    const { listing, outcome: o } = await outcome(page([validPagePayment({ FirstPaymentAmount: 0 })]));
    expect(listing.unread).toHaveLength(1);
    expect(o.status).toBe('unknown');
  });
});

describe('round 10', () => {
  it('a row of another checkout dated outside the window makes the listing incomplete', async () => {
    const stray = validPagePayment({ ID: 1, Date: '2001-01-01T00:00:00Z', ExternalIdentifier: 'sc:other' });
    const { listing, outcome: o } = await outcome(page([stray]));
    expect(listing.complete).toBe(false);
    expect(o.status).toBe('unknown');
    expect((await outcome(page([stray, validPagePayment({ ID: 2 })]))).outcome.status).toBe('unknown');
  });
});

describe('round 11', () => {
  it('an unreadable row not shown inside the window makes the listing incomplete', async () => {
    const stray = { ...pagePayment({ ID: 9, Date: '2001-01-01T00:00:00Z', ExternalIdentifier: 'sc:other' }), Amount: 1.005 };
    const { listing, outcome: o } = await outcome(page([validPagePayment({ ID: 1, Amount: 2 }), stray]));
    expect(listing).toMatchObject({ unread: [{ paymentId: '9', ours: 'no' }], complete: false });
    expect(o.status).toBe('unknown');
  });
});

describe('round 12', () => {
  it('an unreadable attempt of ours hides no customer contradiction', async () => {
    const other = validPagePayment({ ID: 2, CustomerID: 8, DocumentID: 12, Amount: 1.005 });
    const { listing, outcome: o } = await outcome(page([validPagePayment({ ID: 1, Amount: 2 }), other]));
    expect(listing).toMatchObject({ unread: [{ ours: 'maybe' }] });
    expect(o.status).toBe('unknown');
    const both = await outcome(page([validPagePayment({ ID: 1 }), validPagePayment({ ID: 3, DocumentID: 13 }), other]));
    expect(both.outcome.status).toBe('unknown');
  });

  it('an unreadable row of another checkout still lists its id', async () => {
    const stray = { ...validPagePayment({ ID: 9, ExternalIdentifier: 'sc:other' }), Amount: 1.005 };
    const { listing } = await outcome(page([validPagePayment({ ID: 1 }), stray]));
    expect(listing).toMatchObject({ unread: [{ paymentId: '9', ours: 'no' }] });
  });
});

describe('round 13', () => {
  it('an unreadable row whose reference may be ours in another case or form shadows every payment', async () => {
    for (const ref of [REFERENCE.toUpperCase(), '', `${REFERENCE} `]) {
      const other = { ...validPagePayment({ ID: 2, CustomerID: 8, DocumentID: 12, ExternalIdentifier: ref }), Amount: 1.005 };
      const { listing, outcome: o } = await outcome(page([validPagePayment({ ID: 1, Amount: 2 }), other]));
      expect(listing).toMatchObject({ unread: [{ ours: 'by_total', amountMinor: null }] });
      expect(o.status).toBe('unknown');
    }
  });

  it('an attempt of ours that contradicts itself leaves no money outcome beside it', async () => {
    const self = validPagePayment({ ID: 2, Status: '003', AuthNumber: null, DocumentID: 12 });
    expect((await outcome(page([validPagePayment({ ID: 1, Amount: 2 }), self]))).outcome.status).toBe('unknown');
    expect((await outcome(page([validPagePayment({ ID: 1 }), validPagePayment({ ID: 3, DocumentID: 13 }), self]))).outcome.status).toBe('unknown');
  });
});
