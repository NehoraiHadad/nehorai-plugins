import { describe, it, expect, vi } from 'vitest';
import {
  SumitTokenPayments,
  SUMIT_TOKEN_CAPABILITIES,
  matchPayment,
  parseSumitPayment,
  type SumitTokenPayment,
} from '../src/index.js';
import {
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
} from './fixtures/sumit-token.js';

type Reply = { status?: number; body: unknown } | Error;

/** A fetch that answers each call with the next reply and records what was sent. */
function fakeFetch(...replies: Reply[]) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    const r = replies.shift();
    if (!r) throw new Error('unexpected call');
    if (r instanceof Error) throw r;
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status ?? 200 });
  });
  return { fetch: fn as unknown as typeof fetch, sent };
}

const client = (f: typeof fetch) => new SumitTokenPayments({ companyId: 12345, apiKey: 'k', fetch: f });

const purchase = {
  reference: 'sc:pack:op-1',
  customer: { externalIdentifier: 'user-1', name: 'Dana', email: 'dana@example.com' },
  card: { token: '0b8c6a4e-1111-2222-3333-444455556666', expirationMonth: 7, expirationYear: 2029, citizenId: '000000018' },
  amount: { amountMinor: 4990, currency: 'ILS' as const },
  item: { name: 'Credit pack' },
};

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
    const r = await client(fetch).beginTokenize({ identifier: 'x', redirectUrl: 'https://a.test/r' });
    expect(r).toMatchObject({ ok: false, error: { kind: 'unavailable', retryable: true } });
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
    expect(r).toMatchObject({ ok: true, value: { paymentId: '900000001', status: 'succeeded', amount: { amountMinor: 4990, currency: 'ILS' } } });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api.sumit.co.il/billing/payments/charge/');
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

  it('a payment without ValidPayment is unknown_outcome, never success or failure', async () => {
    const { ValidPayment: _omit, ...noVerdict } = validPayment;
    const { fetch } = fakeFetch({ body: envelope(chargeData(noVerdict)) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', retryable: false } });
  });

  it('a lost response after the request was sent is unknown_outcome', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const { fetch } = fakeFetch(reset);
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a request that never left (DNS) is not_sent and retryable', async () => {
    const dns = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const { fetch } = fakeFetch(dns);
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'not_sent', retryable: true } });
  });

  it.each([
    ['a zero amount', { amount: { amountMinor: 0, currency: 'ILS' } }],
    ['a fractional amount', { amount: { amountMinor: 10.5, currency: 'ILS' } }],
    ['an unsupported currency', { amount: { amountMinor: 100, currency: 'GBP' } }],
    ['no reference', { reference: ' ' }],
    ['no token', { card: { ...purchase.card, token: '' } }],
    ['a bad month', { card: { ...purchase.card, expirationMonth: 13 } }],
    ['an amount past the maximum', { amount: { amountMinor: Number.MAX_SAFE_INTEGER, currency: 'ILS' } }],
    ['a five-digit expiration year', { card: { ...purchase.card, expirationYear: 10000 } }],
    ['an item id that is not a positive integer', { item: { name: 'x', id: Number.NaN } }],
  ])('refuses %s without calling SUMIT', async (_case, over) => {
    const { fetch, sent } = fakeFetch();
    const r = await client(fetch).chargeWithToken({ ...purchase, ...(over as object) } as typeof purchase);
    expect(r).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(sent).toHaveLength(0);
  });
});

describe('subscribeWithToken', () => {
  it('sends one recurring/charge: monthly, continuous, starting today, reference as Description', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(recurringChargeData()) });
    const r = await client(fetch).subscribeWithToken(purchase);
    expect(r).toMatchObject({ ok: true, value: { recurringItemId: '500000001', customerId: '800000001', payment: { status: 'succeeded' } } });
    expect(sent[0].url).toBe('https://api.sumit.co.il/billing/recurring/charge/');
    expect(sent[0].body.Items).toEqual([
      {
        Item: { Name: 'Credit pack' },
        Quantity: 1,
        UnitPrice: 49.9,
        Currency: 'ILS',
        Duration_Months: 1,
        Recurrence: 0,
        Description: 'sc:pack:op-1',
      },
    ]);
    expect(sent[0].body).not.toHaveProperty('Items.0.Date_Start');
  });

  it('declined with no standing order created is rejected', async () => {
    const { fetch } = fakeFetch({ body: envelope(recurringChargeData(declinedPayment, [])) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it.each([
    ['declined but a standing order was created', recurringChargeData(declinedPayment, [500000001])],
    ['paid but no standing order id', recurringChargeData(validPayment, [])],
    ['paid and two standing orders', recurringChargeData(validPayment, [500000001, 500000002])],
    ['paid with a malformed id', recurringChargeData(validPayment, ['x'])],
    ['no payment', recurringChargeData(null, [500000001])],
  ])('%s is unknown_outcome', async (_case, data) => {
    const { fetch } = fakeFetch({ body: envelope(data) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});

describe('findPaymentByReference', () => {
  const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-15T00:00:00Z') };
  const ref = 'sc:pack:op-1';

  it('pages through payments/list until HasNextPage is false', async () => {
    const mine = { ...validPayment, ID: 2, ExternalIdentifier: ref };
    const { fetch, sent } = fakeFetch(
      { body: envelope(paymentsListData([{ ...validPayment, ID: 1, ExternalIdentifier: 'other' }], true)) },
      { body: envelope(paymentsListData([mine], false)) }
    );
    const r = await client(fetch).findPaymentByReference(ref, window);
    expect(r).toMatchObject({ ok: true, value: { status: 'found', value: { paymentId: '2' } } });
    expect(sent.map((s) => s.body.StartIndex)).toEqual([0, 1000]);
    expect(sent[0].body).toMatchObject({ Date_From: '2026-12-14T00:00:00.000Z', Date_To: '2026-12-15T00:00:00.000Z' });
  });

  it('a complete listing with nothing that matches the binding is proven_absent', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, Amount: 12 }], false)) });
    const r = await client(fetch).findPaymentByReference(ref, { ...window, binding: { amount: { amountMinor: 4990, currency: 'ILS' } } });
    expect(r).toEqual({ ok: true, value: { status: 'proven_absent' } });
  });

  it('without a binding, any payment in the window is a candidate', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: 'other' }], false)) });
    expect(await client(fetch).findPaymentByReference(ref, window)).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it('an unreferenced payment matching the binding makes it unknown, with the candidate', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([validPayment], false)) });
    const r = await client(fetch).findPaymentByReference(ref, { ...window, binding: { amount: { amountMinor: 4990, currency: 'ILS' } } });
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown', candidates: [{ paymentId: '900000001' }] } });
  });

  it('an unreferenced payment of another amount is not a candidate', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, Amount: 10 }], false)) });
    const r = await client(fetch).findPaymentByReference(ref, { ...window, binding: { amount: { amountMinor: 4990, currency: 'ILS' } } });
    expect(r).toEqual({ ok: true, value: { status: 'proven_absent' } });
  });

  it.each([
    ['the page cap is hit', [{ body: envelope(paymentsListData([], true)) }], 1],
    ['HasNextPage is missing', [{ body: envelope({ Payments: [] }) }], 20],
    ['a row cannot be read', [{ body: envelope(paymentsListData([{ ID: 'not-an-id' }], false)) }], 20],
  ])('an incomplete listing is never proven_absent: %s', async (_case, replies, maxPages) => {
    const { fetch } = fakeFetch(...(replies as Reply[]));
    const r = await client(fetch).findPaymentByReference(ref, { ...window, maxPages });
    expect(r).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it('a page that fails is an error, not a partial answer', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([], true)) }, { status: 503, body: 'down' });
    expect(await client(fetch).findPaymentByReference(ref, window)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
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

  it('by SUMIT customer id', async () => {
    const { fetch, sent } = fakeFetch({ body: envelope(recurringListData([])) });
    expect(await client(fetch).findRecurringByReference(ref, { id: '800000001' })).toEqual({ ok: true, value: { status: 'proven_absent' } });
    expect(sent[0].body.Customer).toEqual({ ID: 800000001 });
  });

  it.each([
    ['two items carry the reference', [recurringItem(), recurringItem({ ID: 2 })]],
    ['an item has no description', [recurringItem({ Description: null })]],
    ['an item cannot be read', [recurringItem({ Description: 'other' }), { ID: null }]],
  ])('%s: unknown', async (_case, rows) => {
    const { fetch } = fakeFetch({ body: envelope(recurringListData(rows)) });
    expect(await client(fetch).findRecurringByReference(ref, { id: '1' })).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it('a BusinessError (for example an unknown customer) is rejected, not absence', async () => {
    const { fetch } = fakeFetch({ body: businessError('Customer not found') });
    expect(await client(fetch).findRecurringByReference(ref, { externalIdentifier: 'nobody' })).toMatchObject({
      ok: false,
      error: { kind: 'rejected' },
    });
  });
});

describe('parsing and capabilities', () => {
  it('reads Currency as the number or the name, and Amount into minor units', () => {
    expect(parseSumitPayment({ ...validPayment, Currency: 'USD', Amount: 19.99 })?.amount).toEqual({ amountMinor: 1999, currency: 'USD' });
    expect(parseSumitPayment({ ...validPayment, Currency: 7 })?.amount).toBeNull();
  });

  it('matchPayment never proves absence from an incomplete listing', () => {
    expect(matchPayment('r', [], { complete: false, unreadable: 0 }, undefined)).toMatchObject({ status: 'unknown' });
    expect(matchPayment('r', [], { complete: true, unreadable: 1 }, undefined)).toMatchObject({ status: 'unknown' });
    expect(matchPayment('r', [], { complete: true, unreadable: 0 }, undefined)).toEqual({ status: 'proven_absent' });
    const p = parseSumitPayment(validPayment) as SumitTokenPayment;
    expect(matchPayment('r', [p], { complete: true, unreadable: 0 }, undefined)).toMatchObject({ status: 'unknown', candidates: [p] });
  });

  it('money calls rely on reference lookup; SUMIT documents no visibility bound', () => {
    expect(SUMIT_TOKEN_CAPABILITIES.chargeWithToken).toEqual({ idempotency: 'reference_lookup', visibilityBoundDocumented: false, movesMoney: true });
    expect(SUMIT_TOKEN_CAPABILITIES.subscribeWithToken.movesMoney).toBe(true);
    expect(SUMIT_TOKEN_CAPABILITIES.beginTokenize).toEqual({ idempotency: 'none', visibilityBoundDocumented: false, movesMoney: false });
  });
});

// Codex review round 5: each case below failed on the first version of the client.
describe('money safety', () => {
  const purchaseOk = () => fakeFetch({ body: envelope(chargeData()) });

  it('a BusinessError that carries a payment is unknown_outcome, not rejected', async () => {
    const { fetch } = fakeFetch({ body: { ...businessError(), Data: chargeData(validPayment) } });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    const { fetch: f2 } = fakeFetch({ body: businessError() });
    expect(await client(f2).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it('a redirect is never followed; for a money call it is unknown_outcome', async () => {
    const { fetch, sent } = fakeFetch({ status: 307, body: '' });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', httpStatus: 307 } });
    expect(sent).toHaveLength(1);
    const init = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect(init.redirect).toBe('manual');
  });

  it.each([
    ['another amount', { ...validPayment, Amount: 1.01 }],
    ['another currency', { ...validPayment, Currency: 1 }],
    ['no amount', { ...validPayment, Amount: null }],
    ['an amount that is not whole cents', { ...validPayment, Amount: 49.901 }],
  ])('a valid payment of %s is unknown_outcome, never success', async (_case, payment) => {
    const { fetch } = fakeFetch({ body: envelope(chargeData(payment)) });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('the exact amount and currency is success', async () => {
    const { fetch } = purchaseOk();
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: true });
  });

  it.each([
    ['ids missing', recurringChargeData(declinedPayment, undefined)],
    ['ids null', recurringChargeData(declinedPayment, null)],
    ['ids not a list', recurringChargeData(declinedPayment, 'none')],
    ['an empty list, but the payment names a standing order', recurringChargeData({ ...declinedPayment, RecurringCustomerItemIDs: [500000001] }, [])],
    ['an empty list, but the payment has an unreadable id list', recurringChargeData({ ...declinedPayment, RecurringCustomerItemIDs: ['x'] }, [])],
  ])('a declined subscribe with %s is unknown_outcome (a standing order may exist)', async (_case, data) => {
    const { fetch } = fakeFetch({ body: envelope(data) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it.each([
    ['id 0', [0]],
    ['id -1', [-1]],
    ['an id past 2^53', [9007199254740993]],
  ])('a subscribe that returns %s is unknown_outcome', async (_case, ids) => {
    const { fetch } = fakeFetch({ body: envelope(recurringChargeData(validPayment, ids)) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a subscribe whose payment names another standing order than the response is unknown_outcome', async () => {
    const { fetch } = fakeFetch({ body: envelope(recurringChargeData({ ...validPayment, RecurringCustomerItemIDs: [7] }, [500000001])) });
    expect(await client(fetch).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a malformed Status never throws', async () => {
    const { fetch } = fakeFetch({ body: { Status: { toString: 0 }, Data: null } });
    expect(await client(fetch).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('a prototype key as a currency is not a currency', () => {
    expect(parseSumitPayment({ ...validPayment, Currency: 'constructor' })?.amount).toBeNull();
  });

  it('a timeout that is not a whole number of milliseconds is refused at construction', () => {
    expect(() => new SumitTokenPayments({ companyId: 1, apiKey: 'k', timeoutMs: 1.5 })).toThrow(/timeoutMs/);
  });
});

describe('lookups prove nothing they cannot', () => {
  const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-15T00:00:00Z') };
  const ref = 'sc:pack:op-1';
  const binding = { amount: { amountMinor: 4990, currency: 'ILS' as const } };

  it('a payment with another ExternalIdentifier that matches the binding is a candidate', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: 'something-else' }], false)) });
    expect(await client(fetch).findPaymentByReference(ref, { ...window, binding })).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it('our reference on an incomplete listing is unknown, not found (a duplicate may follow)', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: ref }], true)) });
    expect(await client(fetch).findPaymentByReference(ref, { ...window, maxPages: 1 })).toMatchObject({
      ok: true,
      value: { status: 'unknown', candidates: [{ paymentId: '900000001' }] },
    });
  });

  it('our reference next to an unreadable row is unknown', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: ref }, { ID: 'x', ExternalIdentifier: ref }], false)) });
    expect(await client(fetch).findPaymentByReference(ref, window)).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it('our reference on a payment of another amount is unknown', async () => {
    const { fetch } = fakeFetch({ body: envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: ref, Amount: 10 }], false)) });
    expect(await client(fetch).findPaymentByReference(ref, { ...window, binding })).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });

  it.each(['9007199254740993', '0', '-5', '12a'])('customer id %s is refused without calling SUMIT', async (id) => {
    const { fetch, sent } = fakeFetch();
    expect(await client(fetch).findRecurringByReference('r', { id })).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(await client(fetch).findPaymentByReference('r', { ...window, binding: { ...binding, customerId: id } })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
    });
    expect(sent).toHaveLength(0);
  });

  it('our standing order next to an unreadable item is unknown', async () => {
    const { fetch } = fakeFetch({ body: envelope(recurringListData([recurringItem({ Description: 'sc:sub:op-1' }), { ID: 'x' }])) });
    expect(await client(fetch).findRecurringByReference('sc:sub:op-1', { id: '1' })).toMatchObject({ ok: true, value: { status: 'unknown' } });
  });
});
