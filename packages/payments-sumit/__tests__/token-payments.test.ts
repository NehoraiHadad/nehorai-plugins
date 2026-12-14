import { describe, it, expect, vi } from 'vitest';
import {
  SumitTokenPayments,
  SUMIT_TOKEN_CAPABILITIES,
  classifyRecurringItems,
  decideLookup,
  parseSumitPayment,
  type ChargeWithTokenParams,
} from '../src/index.js';
import {
  PURCHASE_AMOUNT,
  beginRedirectData,
  businessError,
  chargeData,
  declinedPayment,
  envelope,
  paymentsListData,
  recurringChargeData,
  recurringItem,
  recurringListData,
  validPayment,
  validRecurringPayment,
} from './fixtures/sumit-token.js';

type Reply = { status?: number; body: unknown } | Error;

/** A fetch that answers each call with the next reply and records what was sent. */
function fakeFetch(...replies: Reply[]) {
  const sent: { url: string; body: Record<string, unknown>; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)), init });
    const r = replies.shift();
    if (!r) throw new Error('unexpected call');
    if (r instanceof Error) throw r;
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status ?? 200 });
  });
  return { fetch: fn as unknown as typeof fetch, sent };
}

/** A fetch failure as Node 22 throws it: the socket error, with its code and system call, in `cause`. */
const socketFailure = (code: string, syscall?: string) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) }) });

const client = (f: typeof fetch) => new SumitTokenPayments({ companyId: 12345, apiKey: 'k', fetch: f });

const purchase: ChargeWithTokenParams = {
  reference: 'sc:pack:op-1',
  customer: { externalIdentifier: 'user-1', name: 'Dana', email: 'dana@example.com' },
  card: { token: '0b8c6a4e-1111-2222-3333-444455556666', expirationMonth: 7, expirationYear: 2029, citizenId: '000000018' },
  amount: PURCHASE_AMOUNT,
  item: { name: 'Credit pack' },
};

const fresh = (): ChargeWithTokenParams => structuredClone(purchase);
const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-15T00:00:00Z') };

describe('beginTokenize', () => {
  it('opens the hosted page in TokenizeOnly mode with our identifier', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(beginRedirectData) });
    const before = Date.now();
    const r = await client(fetch).beginTokenize({ identifier: 'sc:pack:op-1', redirectUrl: 'https://app.test/return', currency: 'EUR' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.redirectUrl).toBe(beginRedirectData.RedirectURL);
    expect(r.value.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
    expect(sent[0].url).toBe('https://api.sumit.co.il/creditguy/gateway/beginredirect/');
    expect(sent[0].body).toEqual({
      Credentials: { CompanyID: 12345, APIKey: 'k' },
      Mode: 0,
      Identifier: 'sc:pack:op-1',
      RedirectURL: 'https://app.test/return',
      Currency: 2, // CreditGuy_Typed_Currency.EURO
    });
  });

  it('refuses a redirect URL longer than 255 characters without calling SUMIT', async () => {
    const { fetch, sent } = fakeFetch();
    const r = await client(fetch).beginTokenize({ identifier: 'x', redirectUrl: `https://a.test/${'x'.repeat(250)}` });
    expect(r).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(sent).toHaveLength(0);
  });

  it('a timeout is unavailable (it moves no money) and retryable', async () => {
    const { fetch } = fakeFetch(new DOMException('The operation timed out', 'TimeoutError'));
    expect(await client(fetch).beginTokenize({ identifier: 'x', redirectUrl: 'https://a.test/r' })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retryable: true },
    });
  });

  it('Success without a RedirectURL is unavailable', async () => {
    const { fetch } = fakeFetch({ body: envelope({}) });
    expect(await client(fetch).beginTokenize({ identifier: 'x', redirectUrl: 'https://a.test/r' })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
    });
  });
});

describe('chargeWithToken', () => {
  it('sends one payments/charge with the token, our customer id and the reference on the line', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(chargeData()) });
    const r = await client(fetch).chargeWithToken({ ...purchase, description: 'Credit pack 50' });
    expect(r).toEqual({
      ok: true,
      value: {
        payment: expect.objectContaining({ paymentId: '900000001', status: 'succeeded', amount: PURCHASE_AMOUNT, recurringItemIds: null }),
        customerId: '800000001',
        documentId: '600000001',
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api.sumit.co.il/billing/payments/charge/');
    expect(sent[0].init.redirect).toBe('manual');
    expect(sent[0].body).toEqual({
      Credentials: { CompanyID: 12345, APIKey: 'k' },
      Customer: { ExternalIdentifier: 'user-1', SearchMode: 2, Name: 'Dana', EmailAddress: 'dana@example.com' },
      PaymentMethod: {
        Type: 1,
        CreditCard_Token: purchase.card.token,
        CreditCard_ExpirationMonth: 7,
        CreditCard_ExpirationYear: 2029,
        CreditCard_CitizenID: '000000018',
      },
      Items: [{ Item: { Name: 'Credit pack' }, Quantity: 1, UnitPrice: 49.9, Currency: 'ILS', Description: 'sc:pack:op-1' }],
      VATIncluded: true,
      DocumentDescription: 'Credit pack 50',
    });
  });

  it('a declined payment is rejected, with SUMIT status as the provider code', async () => {
    const { fetch } = fakeFetch({ body: envelope(chargeData(declinedPayment)) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({
      ok: false,
      error: { kind: 'rejected', retryable: false, providerCode: '033' },
    });
  });

  it.each([
    ['no ValidPayment', (() => { const { ValidPayment: _v, ...p } = validPayment; return p; })()],
    ['another amount', { ...validPayment, Amount: 59.9 }],
    ['another currency', { ...validPayment, Currency: 1 }],
    ['no amount', { ...validPayment, Amount: null }],
    ['a fraction of a cent more', { ...validPayment, Amount: 49.900000001 }],
    ['a standing order on a one-off charge', { ...validPayment, RecurringCustomerItemIDs: [87] }],
    ['an unreadable standing-order list', { ...validPayment, RecurringCustomerItemIDs: 'x' }],
    ['another customer than the response', { ...validPayment, CustomerID: 8 }],
    ['no readable id', { ...validPayment, ID: 0 }],
  ])('a payment with %s is unknown_outcome, never success or decline', async (_case, payment) => {
    const { fetch } = fakeFetch({ body: envelope(chargeData(payment)) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', retryable: false } });
  });

  it('a declined payment that names a standing order is unknown_outcome', async () => {
    const { fetch } = fakeFetch({ body: envelope(chargeData({ ...declinedPayment, RecurringCustomerItemIDs: [87] })) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('an explicit empty standing-order list is the same as none', async () => {
    const { fetch } = fakeFetch({ body: envelope(chargeData({ ...validPayment, RecurringCustomerItemIDs: [] })) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: true });
  });

  it('checks the answer against what was sent, not against the caller object changed meanwhile', async () => {
    const params = fresh();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = (async () => {
      await gate;
      return new Response(JSON.stringify(envelope(chargeData({ ...validPayment, Amount: 75 }))));
    }) as unknown as typeof globalThis.fetch;
    const pending = client(fetch).chargeWithToken(params);
    params.amount.amountMinor = 7500;
    release();
    expect(await pending).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it.each([
    ['BusinessError', businessError()],
    ['BusinessError with no Data', { ...businessError(), Data: undefined }],
    ['BusinessError with empty Data', { ...businessError(), Data: {} }],
    ['BusinessError with a payment', { ...businessError(), Data: chargeData() }],
  ])('%s is unknown_outcome: SUMIT does not document that nothing was applied', async (_case, body) => {
    const { fetch } = fakeFetch({ body });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a redirect is not followed and is unknown_outcome', async () => {
    const { fetch, sent } = fakeFetch({ status: 307, body: '' });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', httpStatus: 307 } });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['a DNS failure', socketFailure('ENOTFOUND', 'getaddrinfo')],
    ['a refused connection', socketFailure('ECONNREFUSED', 'connect')],
  ])('%s is not_sent and retryable', async (_case, error) => {
    const { fetch } = fakeFetch(error);
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'not_sent', retryable: true } });
  });

  it.each([
    ['a reset', socketFailure('ECONNRESET', 'read')],
    ['host unreachable while reading', socketFailure('EHOSTUNREACH', 'read')],
    ['a not-sent code without its system call', socketFailure('ECONNREFUSED')],
  ])('%s after the request may have left is unknown_outcome', async (_case, error) => {
    const { fetch } = fakeFetch(error);
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it.each([
    ['a zero amount', { amount: { amountMinor: 0, currency: 'ILS' } }],
    ['a fractional amount', { amount: { amountMinor: 10.5, currency: 'ILS' } }],
    ['an amount past the maximum', { amount: { amountMinor: Number.MAX_SAFE_INTEGER, currency: 'ILS' } }],
    ['an unsupported currency', { amount: { amountMinor: 100, currency: 'GBP' } }],
    ['a prototype key as currency', { amount: { amountMinor: 100, currency: 'constructor' } }],
    ['no reference', { reference: ' ' }],
    ['no token', { card: { ...purchase.card, token: '' } }],
    ['a bad month', { card: { ...purchase.card, expirationMonth: 13 } }],
    ['a five-digit expiration year', { card: { ...purchase.card, expirationYear: 10000 } }],
    ['an item id that is not a positive integer', { item: { name: 'x', id: Number.NaN } }],
  ])('refuses %s without calling SUMIT', async (_case, over) => {
    const { fetch, sent } = fakeFetch();
    const r = await client(fetch).chargeWithToken({ ...purchase, ...(over as object) } as ChargeWithTokenParams);
    expect(r).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(sent).toHaveLength(0);
  });

  it('refuses a timeout that is not a whole number of milliseconds', () => {
    expect(() => new SumitTokenPayments({ companyId: 1, apiKey: 'k', timeoutMs: 1.5 })).toThrow(/timeoutMs/);
  });
});

describe('subscribeWithToken', () => {
  it('sends one recurring/charge: monthly, continuous, starting today, VAT included, reference as Description', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(recurringChargeData(validRecurringPayment, [500000001])) });
    const r = await client(fetch).subscribeWithToken(purchase);
    expect(r).toMatchObject({ ok: true, value: { recurringItemId: '500000001', customerId: '800000001', documentId: '600000001', payment: { status: 'succeeded' } } });
    expect(sent[0].url).toBe('https://api.sumit.co.il/billing/recurring/charge/');
    expect(sent[0].body.VATIncluded).toBe(true);
    expect(sent[0].body.Items).toEqual([
      { Item: { Name: 'Credit pack' }, Quantity: 1, UnitPrice: 49.9, Currency: 'ILS', Duration_Months: 1, Recurrence: 0, Description: 'sc:pack:op-1' },
    ]);
  });

  it('a payment that does not name the standing order is accepted when the response does', async () => {
    const { fetch } = fakeFetch({ body: envelope(recurringChargeData(validPayment, [500000001])) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: true });
  });

  it('declined, with an explicit empty list and no ids on the payment, is rejected', async () => {
    const { fetch } = fakeFetch({ body: envelope(recurringChargeData(declinedPayment, [])) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it.each([
    ['declined, ids absent', recurringChargeData(declinedPayment, 'absent')],
    ['declined, ids null', recurringChargeData(declinedPayment, null)],
    ['declined, ids not a list', recurringChargeData(declinedPayment, 'none')],
    ['declined, but a standing order was created', recurringChargeData(declinedPayment, [500000001])],
    ['declined, an empty list, but the payment names one', recurringChargeData({ ...declinedPayment, RecurringCustomerItemIDs: [500000001] }, [])],
    ['declined, an empty list, but the payment list is unreadable', recurringChargeData({ ...declinedPayment, RecurringCustomerItemIDs: ['x'] }, [])],
    ['paid, no standing order', recurringChargeData(validPayment, [])],
    ['paid, ids absent', recurringChargeData(validPayment, 'absent')],
    ['paid, two standing orders', recurringChargeData(validPayment, [500000001, 500000002])],
    ['paid, id 0', recurringChargeData(validPayment, [0])],
    ['paid, id -1', recurringChargeData(validPayment, [-1])],
    ['paid, an id past 2^53', recurringChargeData(validPayment, [9007199254740993])],
    ['paid, the payment names another standing order', recurringChargeData({ ...validPayment, RecurringCustomerItemIDs: [7] }, [500000001])],
    ['paid, another customer on the payment', recurringChargeData({ ...validRecurringPayment, CustomerID: 8 }, [500000001])],
    ['paid, another amount', recurringChargeData({ ...validRecurringPayment, Amount: 59.9 }, [500000001])],
    ['paid, another currency', recurringChargeData({ ...validRecurringPayment, Currency: 2 }, [500000001])],
    ['paid, no amount', recurringChargeData({ ...validRecurringPayment, Amount: null }, [500000001])],
    ['no payment', recurringChargeData(null, [500000001])],
  ])('%s is unknown_outcome', async (_case, data) => {
    const { fetch } = fakeFetch({ body: envelope(data) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});

describe('findPaymentByReference', () => {
  const ref = 'sc:pack:op-1';

  it('pages by the rows received, and a complete empty listing is proven_absent', async () => {
    const { fetch, sent } = fakeFetch(
      { body: envelope(paymentsListData([], false)) },
    );
    expect(await client(fetch).findPaymentByReference(ref, window)).toEqual({ ok: true, value: { status: 'proven_absent' } });
    expect(sent[0].body).toMatchObject({ Date_From: '2026-12-14T00:00:00.000Z', Date_To: '2026-12-15T00:00:00.000Z', StartIndex: 0 });
  });

  it('advances StartIndex by the rows each page returned, and never proves a payment ours', async () => {
    const { fetch, sent } = fakeFetch(
      { body: envelope(paymentsListData([{ ...validPayment, ID: 1 }], true)) },
      { body: envelope(paymentsListData([{ ...validPayment, ID: 2 }, { ...validPayment, ID: 3 }], false)) }
    );
    const r = await client(fetch).findPaymentByReference(ref, window);
    expect(sent.map((s) => s.body.StartIndex)).toEqual([0, 1]);
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown' } });
    if (r.ok && r.value.status === 'unknown') expect(r.value.candidates.map((p) => p.paymentId).sort()).toEqual(['1', '2', '3']);
  });

  it('any payment in the window is a candidate, whatever its amount or customer', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, Amount: 59.9, CustomerID: 9 }], false)) });
    expect(await client(fetch).findPaymentByReference(ref, window)).toMatchObject({
      ok: true,
      value: { status: 'unknown', candidates: [{ paymentId: '900000001' }] },
    });
  });

  it.each([
    ['the request cap is hit', [{ body: envelope(paymentsListData([], true)) }], 1],
    ['a page promises more but has no rows', [{ body: envelope(paymentsListData([], true)) }], 20],
    ['HasNextPage is missing', [{ body: envelope({ Payments: [] }) }], 20],
    ['HasNextPage is not a boolean', [{ body: envelope(paymentsListData([], 'false')) }], 20],
    ['a row cannot be read', [{ body: envelope(paymentsListData([{ ID: 'not-an-id' }], false)) }], 20],
  ])('never proven_absent when %s', async (_case, replies, maxPages) => {
    const { fetch, sent } = fakeFetch(...(replies as Reply[]));
    expect(await client(fetch).findPaymentByReference(ref, { ...window, maxPages })).toMatchObject({ ok: true, value: { status: 'unknown' } });
    expect(sent).toHaveLength(1);
  });

  it('a page that fails is an error, not a partial answer', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ID: 1 }], true)) }, { status: 503, body: 'down' });
    expect(await client(fetch).findPaymentByReference(ref, window)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });

  it('lists the window it was given, whatever the caller changes meanwhile', async () => {
    const params = { from: new Date(window.from), to: new Date(window.to) };
    const { fetch, sent } = fakeFetch(
      { body: envelope(paymentsListData([{ ...validPayment, ID: 1 }], true)) },
      { body: envelope(paymentsListData([], false)) }
    );
    const pending = client(fetch).findPaymentByReference(ref, params);
    params.from.setUTCFullYear(2000);
    await pending;
    expect(sent.map((s) => s.body.Date_From)).toEqual(['2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z']);
  });
});

describe('findRecurringByReference', () => {
  const ref = 'sc:sub:op-1';

  it('lists the customer, inactive items included, and finds our Description', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(recurringListData([recurringItem({ Status: 3 }), recurringItem({ ID: 2, Description: 'other' })])) });
    const r = await client(fetch).findRecurringByReference(ref, { externalIdentifier: 'user-1' });
    expect(r).toMatchObject({ ok: true, value: { status: 'found', value: { recurringItemId: '500000001', status: 'blocked' } } });
    expect(sent[0].url).toBe('https://api.sumit.co.il/billing/recurring/listforcustomer/');
    expect(sent[0].body).toMatchObject({ Customer: { ExternalIdentifier: 'user-1', SearchMode: 2 }, IncludeInactive: true });
  });

  it('by SUMIT customer id; no items is proven_absent', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(recurringListData([])) });
    expect(await client(fetch).findRecurringByReference(ref, { id: '800000001' })).toEqual({ ok: true, value: { status: 'proven_absent' } });
    expect(sent[0].body.Customer).toEqual({ ID: 800000001 });
  });

  it.each([
    ['two items carry the reference', [recurringItem(), recurringItem({ ID: 2 })], ['2', '500000001']],
    ['an item has no description', [recurringItem({ Description: null })], ['500000001']],
    ['ours next to an item without a description', [recurringItem(), recurringItem({ ID: 2, Description: null })], ['2', '500000001']],
    ['ours next to an unreadable item', [recurringItem(), { ID: null }], ['500000001']],
    ['only other descriptions: the echo of ours is not shown', [recurringItem({ Description: 'other' })], ['500000001']],
  ])('%s: unknown, with the candidates', async (_case, rows, ids) => {
    const { fetch } = fakeFetch({ body: envelope(recurringListData(rows)) });
    const r = await client(fetch).findRecurringByReference(ref, { id: '1' });
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown' } });
    if (r.ok && r.value.status === 'unknown') expect(r.value.candidates.map((i) => i.recurringItemId).sort()).toEqual(ids);
  });

  it.each(['9007199254740993', '0', '-5', '12a'])('customer id %s is refused without calling SUMIT', async (id) => {
    const { fetch, sent } = fakeFetch();
    expect(await client(fetch).findRecurringByReference(ref, { id })).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(sent).toHaveLength(0);
  });

  it('a BusinessError on a read (for example an unknown customer) is rejected, not absence', async () => {
    const { fetch } = fakeFetch({ body: businessError('Customer not found') });
    expect(await client(fetch).findRecurringByReference(ref, { externalIdentifier: 'nobody' })).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });
});

describe('evidence', () => {
  it('decideLookup gives nothing stronger than the evidence', () => {
    const done = { complete: true, unreadable: 0 };
    expect(decideLookup(done, [], [])).toEqual({ status: 'proven_absent' });
    expect(decideLookup(done, ['a'], [])).toEqual({ status: 'found', value: 'a' });
    expect(decideLookup(done, ['a'], ['b'])).toMatchObject({ status: 'unknown', candidates: ['a', 'b'] });
    expect(decideLookup(done, ['a', 'b'], [])).toMatchObject({ status: 'unknown', candidates: ['a', 'b'] });
    expect(decideLookup(done, [], ['b'])).toMatchObject({ status: 'unknown', candidates: ['b'] });
    expect(decideLookup({ complete: false, unreadable: 0 }, ['a'], [])).toMatchObject({ status: 'unknown', candidates: ['a'] });
    expect(decideLookup({ complete: true, unreadable: 1 }, [], [])).toMatchObject({ status: 'unknown', candidates: [] });
  });

  it('another description rules an item out only once our reference is shown to be echoed', () => {
    const item = (description: string | null) => ({ description });
    expect(classifyRecurringItems('r', [item('x')])).toEqual({ proven: [], possible: [item('x')] });
    expect(classifyRecurringItems('r', [item('r'), item('x')])).toEqual({ proven: [item('r')], possible: [] });
    expect(classifyRecurringItems('r', [item('r'), item(null)])).toEqual({ proven: [item('r')], possible: [item(null)] });
  });
});

describe('parsing and capabilities', () => {
  it('reads Currency as the number or the name, and Amount into exact minor units', () => {
    expect(parseSumitPayment({ ...validPayment, Currency: 'USD', Amount: 19.99 })?.amount).toEqual({ amountMinor: 1999, currency: 'USD' });
    for (const bad of [{ Currency: 7 }, { Currency: 'constructor' }, { Amount: 1e-9 }, { Amount: 49.900000001 }, { Amount: -1 }, { Amount: 0 }]) {
      expect(parseSumitPayment({ ...validPayment, ...bad })?.amount, JSON.stringify(bad)).toBeNull();
    }
  });

  it('holds ids only as positive integers it can represent exactly', () => {
    for (const ID of [0, -1, 1.5, 9007199254740993, '9007199254740993', 'x', null]) {
      expect(parseSumitPayment({ ...validPayment, ID }), JSON.stringify(ID)).toBeNull();
    }
    expect(parseSumitPayment({ ...validPayment, ID: '42' })?.paymentId).toBe('42');
  });

  it('money calls rely on reference lookup; SUMIT documents no visibility bound', () => {
    expect(SUMIT_TOKEN_CAPABILITIES.chargeWithToken).toEqual({ idempotency: 'reference_lookup', visibilityBoundDocumented: false, movesMoney: true });
    expect(SUMIT_TOKEN_CAPABILITIES.subscribeWithToken.movesMoney).toBe(true);
    expect(SUMIT_TOKEN_CAPABILITIES.beginTokenize).toEqual({ idempotency: 'none', visibilityBoundDocumented: false, movesMoney: false });
  });
});
