import { describe, expect, it, vi } from 'vitest';
import { customerPage, unknownCustomer } from './fixtures/customer-page.js';
import { lookupPermitsCreate } from '@nehorai/payments';
import { SUMIT_BILLING_CAPABILITIES, SUMIT_BILLING_ENDPOINTS, SumitBilling, checkoutOutcome, renewalOutcome, type SumitBillingPayment } from '../src/index.js';
import { parseStrict, JsonNumber, JsonObject } from '../src/billing/json.js';
import { hundredths, readAmount, readDate, readId } from '../src/billing/read.js';
import { provablyNotSent, requestJson, RawId } from '../src/billing/transport.js';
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
  todayData,
  validPagePayment,
} from './fixtures/sumit-billing.js';
import {
  DECLINED_PAGE_REFERENCE,
  EXPIRED_PAGE_REFERENCE,
  liveBeginRedirect,
  liveBillingApproval,
  liveBillingApprovalListed,
  liveCheckoutReturn,
  livePaidPaymentsList,
  livePaymentsGet,
  liveTokenDecline,
  livePaymentsList,
  LATER_ORDER_REFERENCE,
  TODAY_ORDER_REFERENCE,
  liveOrdersAfterCancel,
  liveOrdersListed,
  liveTodayOrder,
  liveLaterOrder,
  liveRecurringEmpty,
  liveRecurringLater,
  liveRecurringPaymentListed,
  liveRecurringPaymentWhole,
  liveRecurringToday,
} from './fixtures/sumit-live.js';

/** A fetch that answers each call with the next body, recording the requests' text. */
function recorder(...answers: Array<unknown | { status: number; body: string }>) {
  const sent: Array<{ url: string; body: string }> = [];
  let n = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: await new Response(init.body).text() });
    const a = answers[n++];
    if (a && typeof a === 'object' && 'status' in a && 'body' in a) return new Response((a as { body: string }).body, { status: (a as { status: number }).status });
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent, client: new SumitBilling({ companyId: 7, apiKey: 'key', fetch }) };
}

/** A first charge always ahead of today, so the fixture does not expire. */
const AHEAD = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
const checkout = {
  reference: REFERENCE,
  customer: { externalIdentifier: 'user-1', name: 'Dana', email: 'd@example.test' },
  items: [{ name: 'Credits', unitAmountMinor: 1999, quantity: 2 }],
  currency: 'ILS' as const,
  redirectUrl: 'https://app.test/billing/return',
  cancelUrl: 'https://app.test/billing/cancel',
  expirationHours: 240,
  saveCard: false,
};
const subscription = {
  reference: 'sc:sub-1',
  customerId: CUSTOMER_ID,
  paymentMethodId: METHOD_ID,
  amount: AMOUNT,
  item: { name: 'Monthly plan' },
  dateStart: AHEAD,
};
const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') };

describe('beginCheckout', () => {
  it('sends the page request the design names, once, and returns the link, the total and its expiry', async () => {
    const r = recorder(liveBeginRedirect);
    const before = Date.now();
    const res = await r.client.beginCheckout(checkout);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.redirectUrl).toBe(liveBeginRedirect.Data.RedirectURL);
    expect(res.value.amount).toEqual({ amountMinor: 3998, currency: 'ILS' });
    expect(res.value.expiresBy.getTime()).toBeGreaterThanOrEqual(before + 240 * 3_600_000);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.url).toBe(`https://api.sumit.co.il${SUMIT_BILLING_ENDPOINTS.BEGIN_CHECKOUT}`);
    expect(JSON.parse(r.sent[0]!.body)).toEqual({
      Credentials: { CompanyID: 7, APIKey: 'key' },
      Customer: { ExternalIdentifier: 'user-1', SearchMode: 2, Name: 'Dana', EmailAddress: 'd@example.test' },
      Items: [{ Item: { Name: 'Credits' }, Quantity: 2, UnitPrice: 19.99, Currency: 0, Description: REFERENCE }],
      VATIncluded: true,
      RedirectURL: 'https://app.test/billing/return',
      CancelRedirectURL: 'https://app.test/billing/cancel',
      ExternalIdentifier: REFERENCE,
      ExpirationHours: 240,
      MaximumPayments: 1,
      PreventSavingPaymentMethod: true,
    });
  });

  it('saves the card only when asked', async () => {
    const r = recorder(liveBeginRedirect);
    await r.client.beginCheckout({ ...checkout, saveCard: true });
    expect(JSON.parse(r.sent[0]!.body).PreventSavingPaymentMethod).toBe(false);
  });

  it('refuses bad input before sending anything', async () => {
    const bad = [
      { ...checkout, reference: '' },
      { ...checkout, expirationHours: 0 },
      { ...checkout, expirationHours: 241 },
      { ...checkout, expirationHours: 1.5 },
      { ...checkout, saveCard: undefined },
      { ...checkout, redirectUrl: 'http://app.test/r' },
      { ...checkout, redirectUrl: 'javascript:alert(1)' },
      { ...checkout, cancelUrl: 'ftp://x' },
      { ...checkout, currency: 'GBP' },
      { ...checkout, items: [] },
      { ...checkout, items: [{ name: 'x', unitAmountMinor: 0 }] },
      { ...checkout, items: [{ name: 'x', unitAmountMinor: 1.5 }] },
      { ...checkout, items: [{ name: 'x', unitAmountMinor: 100, quantity: 0 }] },
      { ...checkout, items: [{ name: 'x', unitAmountMinor: 10_000_000_000, quantity: 2 }] },
      { ...checkout, customer: { externalIdentifier: 'u', name: ' ' } },
    ];
    for (const params of bad) {
      const r = recorder();
      const res = await r.client.beginCheckout(params as never);
      expect(res, JSON.stringify(params)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
      expect(r.sent).toHaveLength(0);
    }
  });

  it('is unavailable when the answer is not exactly an https link', async () => {
    for (const data of [{}, { RedirectURL: 'http://evil.test' }, { RedirectURL: 'https://pay.sumit.co.il/x', Extra: 1 }, { RedirectURL: 5 }]) {
      const res = await recorder(envelope(data)).client.beginCheckout(checkout);
      expect(res).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    }
  });
});

describe('readCheckoutReturn', () => {
  const client = new SumitBilling({ companyId: 1, apiKey: 'k', fetch: (async () => new Response('')) as unknown as typeof fetch });
  it('reads the three return parameters as a hint', () => {
    expect(client.readCheckoutReturn('?OG-PaymentID=2756977053&OG-CustomerID=2756972686&OG-ExternalIdentifier=sc%3Acheckout-1')).toEqual({
      paymentId: '2756977053',
      customerId: '2756972686',
      reference: 'sc:checkout-1',
    });
  });
  it('drops anything that is not one well-formed value', () => {
    expect(client.readCheckoutReturn('OG-PaymentID=0&OG-CustomerID=1&OG-CustomerID=2&OG-ExternalIdentifier=')).toEqual({ paymentId: null, customerId: null, reference: null });
    expect(client.readCheckoutReturn(new URLSearchParams('OG-PaymentID=12abc'))).toEqual({ paymentId: null, customerId: null, reference: null });
  });
});

describe('getCustomerPageUrl', () => {
  it('requests the hosted page with an exact numeric customer id', async () => {
    const r = recorder(customerPage);
    expect(await r.client.getCustomerPageUrl('9007199254740993')).toEqual({ ok: true, value: customerPage.Data.CustomerHistoryURL });
    expect(r.sent[0].url).toMatch(/\/accounting\/customers\/getdetailsurl\/$/);
    expect(r.sent[0].body).toContain('"CustomerID":9007199254740993');
    expect(JSON.parse(r.sent[0].body).Credentials).toMatchObject({ CompanyID: 7, APIKey: 'key' });
  });

  it('rejects invalid ids locally and maps a business error on HTTP 200', async () => {
    const r = recorder(unknownCustomer);
    expect(await r.client.getCustomerPageUrl('0')).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(r.sent).toHaveLength(0);
    expect(await r.client.getCustomerPageUrl('123')).toMatchObject({ ok: false, error: { kind: 'rejected', providerCode: '1' } });
  });

  it('rejects missing or untrusted links without echoing them', async () => {
    for (const CustomerHistoryURL of [undefined, 'bad', 'http://pay.sumit.co.il/private', 'https://notsumit.co.il/private', 'https://sumit.co.il.evil.test/private']) {
      const result = await recorder(envelope({ CustomerHistoryURL })).client.getCustomerPageUrl('123');
      expect(result).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
});

describe('getPayment', () => {
  it('reads the recorded token decline whole, with the int64 id it asked for written exactly', async () => {
    const r = recorder(livePaymentsGet);
    const res = await r.client.getPayment('2756962625');
    expect(r.sent[0]!.body).toContain('"PaymentID":2756962625');
    expect(res).toMatchObject({
      ok: true,
      value: {
        paymentId: '2756962625',
        customerId: '2756962622',
        status: 'failed',
        amount: { amountMinor: 100, currency: 'ILS' },
        reference: null,
        documentId: null,
        authNumber: null,
        paymentMethod: { id: '2756962623', type: 'credit_card', lastDigits: '0772', expirationMonth: 5, expirationYear: 2031 },
        recurringItemIds: [],
        providerStatus: '004',
      },
    });
  });

  it('sends an id past 2^53 as its digits', async () => {
    const r = recorder(envelope({ Payment: pagePayment() }));
    await r.client.getPayment('9007199254740993');
    expect(r.sent[0]!.body).toContain('"PaymentID":9007199254740993');
  });

  it('is unavailable for another payment, an unknown field, or an unreadable value', async () => {
    const cases = [
      envelope({ Payment: pagePayment({ ID: 1 }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, Refunded: true }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053 }), Extra: 1 }),
      envelope({ Payment: pagePayment({ ID: 2756977053, Date: '2026-02-30T00:00:00' }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, Currency: 'ILS' }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, Amount: 1.005 }) }),
      envelope({ Payment: validPagePayment({ ID: 2756977053, PaymentMethod: { ...(pagePayment().PaymentMethod as object), Type: 0 } }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, PaymentMethod: { ...(pagePayment().PaymentMethod as object), CreditCard_Number: '4580' } }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, NonFirstPaymentAmount: 0.5 }) }),
      envelope({ Payment: pagePayment({ ID: 2756977053, PaymentMethod: { ...(pagePayment().PaymentMethod as object), CreditCard_LastDigits: '49' } }) }),
    ];
    for (const body of cases) {
      const res = await recorder(body).client.getPayment('2756977053');
      expect(res, JSON.stringify(body).slice(0, 200)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    }
  });
});

describe('renewalOutcome', () => {
  async function pair(listed = liveRecurringPaymentListed, detail: typeof liveRecurringPaymentWhole | typeof liveTokenDecline = liveRecurringPaymentWhole) {
    const { client } = recorder(envelope(listData([listed])), envelope({ Payment: detail }));
    const list = await client.listPayments(window);
    const get = await client.getPayment(String(detail.ID));
    if (!list.ok || !list.value.payments[0] || !get.ok) throw new Error('unreadable payment fixture');
    return { row: list.value.payments[0], whole: get.value };
  }

  it('completes the recorded renewal and keeps the listed order', async () => {
    const { row, whole } = await pair();
    expect(row).toMatchObject({ authNumber: null, documentId: null, status: 'unknown' });
    expect(whole.recurringItemIds).toEqual([]);
    expect(renewalOutcome(row, whole)).toEqual({
      status: 'succeeded', payment: { ...whole, recurringItemIds: ['2758875796'] },
    });
  });

  it('synthetic clean renewal decline', async () => {
    const { row, whole } = await pair({ ...liveTokenDecline, RecurringCustomerItemIDs: [77] }, liveTokenDecline);
    expect(renewalOutcome(row, whole)).toEqual({ status: 'declined', payment: { ...whole, recurringItemIds: ['77'] } });
  });

  it('synthetic decline with a document is unclear even when both reads agree', async () => {
    const decline = { ...liveTokenDecline, DocumentID: 42 };
    const { row, whole } = await pair({ ...decline, RecurringCustomerItemIDs: [77] }, decline);
    expect(renewalOutcome(row, whole).status).toBe('unclear');
  });

  it('synthetic completion preserves an authorization or document already listed', async () => {
    const { row, whole } = await pair();
    expect(renewalOutcome({ ...row, authNumber: 'other' }, whole).status).toBe('unclear');
    expect(renewalOutcome({ ...row, documentId: '9' }, whole).status).toBe('unclear');
  });

  it.each<[string, Partial<SumitBillingPayment>]>([
    ['id', { paymentId: '9' }],
    ['amount', { amount: { amountMinor: 101, currency: 'ILS' } }],
    ['currency', { amount: { amountMinor: 100, currency: 'USD' } }],
    ['customer', { customerId: '9' }],
    ['date', { date: '2026-12-15T10:40:55+02:00' }],
    ['reference', { reference: REFERENCE }],
    ['order ids', { recurringItemIds: ['9'] }],
    ['missing authorization despite claimed success', { authNumber: null }],
    ['unsupported status', { status: 'unknown' }],
  ])('synthetic disagreement on %s is unclear', async (_, change) => {
    const { row, whole } = await pair();
    expect(renewalOutcome(row, { ...whole, ...change })).toMatchObject({ status: 'unclear', reason: expect.any(String) });
  });

  it('synthetic rows leave attribution to the caller and compare stated ids as a set', async () => {
    const { row, whole } = await pair();
    for (const recurringItemIds of [[], ['1', '2']]) {
      const listed = { ...row, recurringItemIds };
      const expected = { status: 'succeeded', payment: { ...whole, recurringItemIds } };
      expect(renewalOutcome(listed, whole)).toEqual(expected);
      expect(renewalOutcome(listed, { ...whole, recurringItemIds: [...recurringItemIds].reverse() })).toEqual(expected);
      expect(renewalOutcome(listed, { ...whole, recurringItemIds: ['1'] }).status).toBe('unclear');
    }
  });
});

describe('findPaymentsByReference and checkoutOutcome, on the recorded listing', () => {
  it('a declined attempt on the page carries our reference; the page that hung and was rate-limited added nothing', async () => {
    const res = await recorder(livePaymentsList).client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({ complete: true, unread: [], unattributed: [] });
    expect(res.value.attempts.map((p) => [p.paymentId, p.status, p.providerStatus])).toEqual([['2756977053', 'failed', '003']]);
    const outcome = checkoutOutcome(res.value, AMOUNT);
    expect(outcome.status).toBe('not_paid');
    if (outcome.status === 'not_paid') expect(outcome.declined.map((p) => p.paymentId)).toEqual(['2756977053']);
  });

  it('the paid page: the listing leaves out the approval, payments/get states it, and the outcome is paid', async () => {
    const r = recorder(livePaidPaymentsList, envelope({ Payment: liveBillingApproval }));
    const res = await r.client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
    if (!res.ok) throw new Error(res.error.message);
    expect(r.sent.map((s) => s.url.replace('https://api.sumit.co.il', ''))).toEqual([SUMIT_BILLING_ENDPOINTS.LIST_PAYMENTS, SUMIT_BILLING_ENDPOINTS.GET_PAYMENT]);
    expect(checkoutOutcome(res.value, AMOUNT, { customerId: CUSTOMER_ID })).toMatchObject({
      status: 'paid',
      payment: { paymentId: '2757603165', authNumber: '0494114', documentId: '2757603222', paymentMethod: { id: '2757603145' } },
    });
    expect(r.client.readCheckoutReturn(liveCheckoutReturn)).toEqual({ paymentId: '2757603165', customerId: CUSTOMER_ID, reference: DECLINED_PAGE_REFERENCE });
  });

  it('a listed approval is not decided when payments/get fails, denies it or disagrees with the row', async () => {
    const seconds = [
      { status: 500, body: 'down' },
      envelope({ Payment: { ...liveBillingApproval, AuthNumber: null } }),
      envelope({ Payment: { ...liveBillingApproval, Amount: 2 } }),
      envelope({ Payment: { ...liveBillingApproval, ValidPayment: false } }),
      envelope({ Payment: { ...liveBillingApproval, ExternalIdentifier: 'sc:other' } }),
    ];
    for (const second of seconds) {
      const res = await recorder(livePaidPaymentsList, second).client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
      if (!res.ok) throw new Error(res.error.message);
      const o = checkoutOutcome(res.value, AMOUNT);
      expect(o.status, JSON.stringify(second)).toBe('unknown');
      if (o.status === 'unknown') expect(o.candidates.map((p) => p.paymentId)).toContain('2757603165');
    }
    // A row that states an approval is read whole all the same: its word alone decides nothing.
    for (const second of [{ status: 500, body: 'down' }, envelope({ Payment: { ...liveBillingApproval, ValidPayment: false } })]) {
      const stated = await recorder(envelope(listData([liveBillingApproval])), second).client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
      expect(stated.ok && checkoutOutcome(stated.value, AMOUNT)).toMatchObject({ status: 'unknown', candidates: expect.arrayContaining([expect.objectContaining({ paymentId: '2757603165' })]) });
    }
    // A document the row does state must be the same one.
    const row = { ...liveBillingApproval, AuthNumber: null, DocumentID: 5 };
    const res = await recorder(envelope(listData([row])), envelope({ Payment: liveBillingApproval })).client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
    expect(res.ok && checkoutOutcome(res.value, AMOUNT).status).toBe('unknown');
  });

  it('a customer with no standing order, found by our own reference, proves the order absent (recorded)', async () => {
    const r = recorder(liveRecurringEmpty);
    expect(await r.client.findRecurringByReference('sc:sub-1', { externalIdentifier: 'probe-user-1797283200614' })).toMatchObject({ ok: true, value: { status: 'proven_absent' } });
    expect(JSON.parse(r.sent[0]!.body).Customer).toEqual({ ExternalIdentifier: 'probe-user-1797283200614', SearchMode: 2 });
  });

  it('a standing-order payment in the window leaves a checkout decided (recorded)', async () => {
    const listing = envelope(listData([liveRecurringPaymentListed]));
    const unpaid = await recorder(listing).client.findPaymentsByReference(EXPIRED_PAGE_REFERENCE, window);
    expect(unpaid.ok && checkoutOutcome(unpaid.value, AMOUNT).status).toBe('not_paid');
    const both = envelope(listData([liveBillingApprovalListed, liveRecurringPaymentListed]));
    const paid = await recorder(both, envelope({ Payment: liveBillingApproval })).client.findPaymentsByReference(DECLINED_PAGE_REFERENCE, window);
    expect(paid.ok && checkoutOutcome(paid.value, AMOUNT).status).toBe('paid');
  });

  it('reads a decline naming a standing order as failed unless it also names a document (not recorded)', async () => {
    const decline = { ...liveTokenDecline, RecurringCustomerItemIDs: [77] };
    const { client } = recorder(envelope({ Payment: decline }), envelope({ Payment: { ...decline, DocumentID: 42 } }));
    expect(await client.getPayment(String(decline.ID))).toMatchObject({ value: { status: 'failed', recurringItemIds: ['77'] } });
    expect(await client.getPayment(String(decline.ID))).toMatchObject({ value: { status: 'unknown' } });
  });

  it('lists recorded account rows with their customers, references and order ids without fetching details', async () => {
    const { client, sent } = recorder(envelope(listData([liveBillingApprovalListed, liveRecurringPaymentListed])));
    expect(await client.listPayments(window)).toMatchObject({ ok: true, value: {
      complete: true, unreadable: 0, unreadableIds: [], payments: [
        { customerId: String(liveBillingApprovalListed.CustomerID), reference: DECLINED_PAGE_REFERENCE, recurringItemIds: [] },
        { customerId: String(liveRecurringPaymentListed.CustomerID), reference: null, recurringItemIds: ['2758875796'] },
      ],
    } });
    expect(sent).toHaveLength(1);
  });

  it('counts unreadable rows separately from missing pages (not recorded)', async () => {
    const rows = [liveRecurringPaymentListed, { ...liveBillingApprovalListed, Amount: 'bad' }];
    const { client } = recorder(envelope(listData(rows)), envelope(listData(rows, true)));
    expect(await client.listPayments(window)).toMatchObject({ value: {
      complete: true, unreadable: 1, unreadableIds: [String(liveBillingApprovalListed.ID)], payments: [{ recurringItemIds: ['2758875796'] }],
    } });
    expect(await client.listPayments(window)).toMatchObject({ value: { complete: false, unreadable: 1 } });
  });

  it('lists the recorded canceled and waiting orders with their terms', async () => {
    const result = await recorder(liveOrdersAfterCancel).client.listRecurringForCustomer({ id: CUSTOMER_ID });
    expect(result).toMatchObject({ ok: true, value: { unreadable: 0, items: [
      { status: 'canceled', description: TODAY_ORDER_REFERENCE, quantity: 1, currency: null, unitAmountMinor: 100, dateStart: liveTodayOrder.Date_Start },
      { status: 'pending_first_payment', description: LATER_ORDER_REFERENCE, dateStart: liveLaterOrder.Date_Start },
    ] } });
  });

  it('keeps both orders with one description and reads root quantity and item currency (not recorded)', async () => {
    const other = { ...liveLaterOrder, Description: TODAY_ORDER_REFERENCE, Quantity: 2, UnitPrice: 0, Item: { Currency: 1 } };
    const answer = envelope({ RecurringItems: [liveTodayOrder, other] });
    const { client } = recorder(answer, answer);
    expect(await client.listRecurringForCustomer({ id: CUSTOMER_ID })).toMatchObject({ value: { items: [
      { recurringItemId: String(liveTodayOrder.ID) },
      { recurringItemId: String(other.ID), quantity: 2, unitAmountMinor: 0, currency: 'USD' },
    ] } });
    expect(await client.findRecurringByReference(TODAY_ORDER_REFERENCE, { id: CUSTOMER_ID })).toMatchObject({
      value: { status: 'unknown', candidates: [{}, {}] },
    });
  });

  it('a standing order is found by our reference beside another, charged, waiting or canceled (recorded)', async () => {
    const find = async (answer: unknown, reference: string) => recorder(answer).client.findRecurringByReference(reference, { id: CUSTOMER_ID });
    expect(await find(liveOrdersListed, TODAY_ORDER_REFERENCE)).toMatchObject({ ok: true, value: { status: 'found', value: { recurringItemId: '2758875796', status: 'active', unitAmountMinor: 100 } } });
    expect(await find(liveOrdersListed, LATER_ORDER_REFERENCE)).toMatchObject({ ok: true, value: { status: 'found', value: { recurringItemId: '2758875622', status: 'pending_first_payment' } } });
    expect(await find(liveOrdersAfterCancel, TODAY_ORDER_REFERENCE)).toMatchObject({ ok: true, value: { status: 'found', value: { status: 'canceled' } } });
    expect(await find(liveOrdersListed, 'sc:sub-1')).toMatchObject({ ok: true, value: { status: 'unknown', candidates: [{}, {}] } });
  });

  it('the page left unpaid until it expired shows no payment at all', async () => {
    const res = await recorder(livePaymentsList).client.findPaymentsByReference(EXPIRED_PAGE_REFERENCE, window);
    expect(res.ok && res.value.attempts).toEqual([]);
    if (res.ok) expect(checkoutOutcome(res.value, AMOUNT)).toMatchObject({ status: 'not_paid', declined: [] });
  });

  it('a not_paid outcome describes the listing, so it never permits a second checkout charge by itself', async () => {
    const res = await recorder(livePaymentsList).client.findPaymentsByReference(EXPIRED_PAGE_REFERENCE, window);
    if (!res.ok) throw new Error('read failed');
    const o = checkoutOutcome(res.value, AMOUNT);
    if (o.status !== 'not_paid') throw new Error(o.status);
    expect(lookupPermitsCreate({ status: 'proven_absent', listedFrom: o.listedFrom }, SUMIT_BILLING_CAPABILITIES.subscribeOnSavedMethod, new Date(0))).toBe(false);
  });

  it('sends the window and pages by 1000', async () => {
    const r = recorder(envelope(listData([])));
    await r.client.findPaymentsByReference(REFERENCE, window);
    expect(JSON.parse(r.sent[0]!.body)).toMatchObject({ Date_From: '2026-12-14T00:00:00.000Z', Date_To: '2026-12-16T00:00:00.000Z', StartIndex: 0 });
  });

  it('valid attempts are decided only when no unread row may be another version of them', () => {
    const row = (paymentId: string | null) => ({ paymentId, ours: 'no' as const, amountMinor: null, currency: null });
    const listing = {
      listedFrom: new Date(),
      window,
      // The unreadable row's id was read, and it is neither attempt.
      unread: [row('9')],
      complete: true,
      attempts: [
        { ...validFact('1') },
        { ...validFact('2') },
      ],
      unattributed: [],
    };
    expect(checkoutOutcome(listing, AMOUNT).status).toBe('paid_more_than_once');
    // An unreadable row whose id is one of them, or unknown, may be another version of it.
    expect(checkoutOutcome({ ...listing, unread: [row('2')] }, AMOUNT).status).toBe('unknown');
    expect(checkoutOutcome({ ...listing, unread: [row(null)] }, AMOUNT).status).toBe('unknown');
    // A listing cut short: the rows never read may be versions of either.
    expect(checkoutOutcome({ ...listing, complete: false }, AMOUNT).status).toBe('unknown');
    expect(checkoutOutcome({ ...listing, attempts: [validFact('1')] }, AMOUNT).status).toBe('paid');
    expect(checkoutOutcome({ ...listing, unread: [], attempts: [validFact('1')] }, AMOUNT).status).toBe('paid');
    expect(checkoutOutcome({ ...listing, unread: [], attempts: [validFact('1')] }, { amountMinor: 100, currency: 'USD' }).status).toBe('paid_wrong_amount');
    expect(checkoutOutcome({ ...listing, unread: [], attempts: [], listedFrom: new Date(Number.NaN) }, AMOUNT).status).toBe('unknown');
  });
});

function validFact(id: string) {
  return {
    paymentId: id,
    customerId: CUSTOMER_ID,
    validPayment: true,
    status: 'succeeded' as const,
    amount: AMOUNT,
    reference: REFERENCE,
    documentId: null,
    authNumber: '1',
    date: '2026-12-15T10:00:00+02:00',
    paymentMethod: null,
    recurringItemIds: [],
    providerStatus: '000',
    providerStatusDescription: null,
  };
}

describe('subscribeOnSavedMethod', () => {
  it('reads both recorded answers: nothing charged before a later start, and one charge today', async () => {
    const order = { ...subscription, paymentMethodId: '2757603145' };
    expect(await recorder(liveRecurringLater).client.subscribeOnSavedMethod(order)).toEqual({
      ok: true,
      value: { recurringItemId: '2758875622', customerId: CUSTOMER_ID, payment: null, documentId: null },
    });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T07:40:54.380Z') });
    try {
      expect(await recorder(liveRecurringToday).client.subscribeOnSavedMethod({ ...order, dateStart: undefined })).toMatchObject({
        ok: true,
        value: { recurringItemId: '2758875796', documentId: '2758875803', payment: { paymentId: '2758875795', status: 'succeeded', authNumber: '0494273', recurringItemIds: ['2758875796'] } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('pins the first payment\'s method, starts a month later, and stamps our reference', async () => {
    const r = recorder(envelope(laterStartData()));
    const res = await r.client.subscribeOnSavedMethod(subscription);
    expect(res).toEqual({ ok: true, value: { recurringItemId: '2756991001', customerId: CUSTOMER_ID, payment: null, documentId: null } });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.body).toBe(
      `{"Credentials":{"CompanyID":7,"APIKey":"key"},"Customer":{"ID":${CUSTOMER_ID}},"PaymentMethod":{"ID":${METHOD_ID}},` +
        `"Items":[{"Item":{"Name":"Monthly plan"},"Quantity":1,"UnitPrice":1,"Currency":0,"Duration_Months":1,"Recurrence":0,"Description":"sc:sub-1","Date_Start":"${AHEAD}"}],"VATIncluded":true}`
    );
  });

  it('a charge today: ok only for a valid payment of the amount on the pinned method', async () => {
    const today = { ...subscription, dateStart: undefined };
    expect(await recorder(envelope(todayData())).client.subscribeOnSavedMethod(today)).toMatchObject({
      ok: true,
      value: { recurringItemId: '2756991001', payment: { paymentId: '2756991002', status: 'succeeded' }, documentId: '2756991003' },
    });
    const otherMethod = todayData(2756991001, { PaymentMethod: { ...(pagePayment().PaymentMethod as object), ID: 99 } });
    expect(await recorder(envelope(otherMethod)).client.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder(envelope(todayData(2756991001, { Amount: 2 }))).client.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder(envelope(declinedTodayData())).client.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'rejected', providerCode: '003' } });
  });

  it('a decline that reports approval, or a later start that charged today, is unclear', async () => {
    const today = { ...subscription, dateStart: undefined };
    const approvedDecline = { ...declinedTodayData(), Payment: pagePayment({ ID: 2756991004, ExternalIdentifier: null, Status: '000' }) };
    expect(await recorder(envelope(approvedDecline)).client.subscribeOnSavedMethod(today)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder(envelope(todayData())).client.subscribeOnSavedMethod(subscription)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder(envelope({ ...laterStartData(), RecurringCustomerItemIDs: [1, 2] })).client.subscribeOnSavedMethod(subscription)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder(envelope({ ...laterStartData(), CustomerID: 5 })).client.subscribeOnSavedMethod(subscription)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });

  it('keeps int64 ids past 2^53 exactly in evidence', async () => {
    const body = JSON.stringify(envelope({ ...laterStartData(), RecurringCustomerItemIDs: [1, 2] })).replace('"RecurringCustomerItemIDs":[1,2]', '"RecurringCustomerItemIDs":[9007199254740993,9007199254740995]');
    const res = await recorder(body).client.subscribeOnSavedMethod(subscription);
    expect(res).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', evidence: { 'Data.RecurringCustomerItemIDs': '9007199254740993,9007199254740995' } } });
  });

  it('HTTP 403 with a body that shows a charge, even without a readable id, is unknown_outcome', async () => {
    const body = JSON.stringify(envelope({ Payment: { ValidPayment: true, ID: 'x' } }));
    expect(await recorder({ status: 403, body }).client.subscribeOnSavedMethod(subscription)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await recorder({ status: 403, body: 'Forbidden' }).client.subscribeOnSavedMethod(subscription)).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
  });

  it('refuses bad input before sending anything', async () => {
    for (const params of [
      { ...subscription, paymentMethodId: undefined },
      { ...subscription, paymentMethodId: '0' },
      { ...subscription, customerId: '1e3' },
      { ...subscription, dateStart: '2027-02-30' },
      { ...subscription, amount: { amountMinor: 1, currency: 'GBP' } },
    ]) {
      const r = recorder();
      expect(await r.client.subscribeOnSavedMethod(params as never)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
      expect(r.sent).toHaveLength(0);
    }
  });
});

describe('cancelRecurring', () => {
  it('ok only from a clean empty answer', async () => {
    const r = recorder(envelope({}));
    expect(await r.client.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '2756991001' })).toEqual({ ok: true, value: undefined });
    expect(JSON.parse(r.sent[0]!.body)).toMatchObject({ Customer: { ID: 2756972686 }, RecurringCustomerItemID: 2756991001 });
    expect(await recorder(envelope({ Canceled: true })).client.cancelRecurring({ customerId: CUSTOMER_ID, recurringItemId: '1' })).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});

describe('the strict reader', () => {
  it('keeps every number as its text and reports a key named twice', () => {
    const { tree, duplicateKey } = parseStrict('{"a":9007199254740993,"b":[1.005,{"c":null}],"a":2}');
    expect(duplicateKey).toBe(true);
    expect(tree).toBeInstanceOf(JsonObject);
    const a = (tree as JsonObject).entries.get('a')!;
    expect(a.map((x) => (x as JsonNumber).literal)).toEqual(['9007199254740993', '2']);
  });

  it('reads the same values JSON.parse does, for every shape', () => {
    const plain = (t: unknown): unknown =>
      t instanceof JsonNumber ? Number(t.literal) : t instanceof JsonObject ? Object.fromEntries([...t.entries].map(([k, v]) => [k, plain(v[v.length - 1])])) : Array.isArray(t) ? t.map(plain) : t;
    for (const text of ['{}', '[]', '[[],{}]', '"a\\"b\\\\"', '{"x":{"y":[1,-2.5e3,true,false,null,"\\u00e9"]}}', ' { "k" : [ 1 , 2 ] } ', '0', '"}"', '{"a":"]","b":"\\""}']) {
      expect(plain(parseStrict(text).tree), text).toEqual(JSON.parse(text));
    }
    expect(() => parseStrict('{"a":1,}')).toThrow(SyntaxError);
  });

  it('reads nesting deeper than the call stack', () => {
    const n = 100_000;
    const recurse = (depth: number): number => (depth === 0 ? 0 : 1 + recurse(depth - 1));
    expect(() => recurse(n)).toThrow(RangeError);
    expect(() => parseStrict('{"a":'.repeat(n) + '1' + '}'.repeat(n))).not.toThrow();
  });

  it('reads ids and amounts from the text, never a rounded double', () => {
    expect(readId(new JsonNumber('9007199254740993'))).toEqual({ state: 'value', value: '9007199254740993' });
    expect(readId(new JsonNumber('9223372036854775808')).state).toBe('unreadable');
    expect(readId(new JsonNumber('1.0')).state).toBe('unreadable');
    expect(readId(new JsonNumber('0')).state).toBe('absent');
    expect(readId('5').state).toBe('unreadable');
    expect(hundredths('19.99')).toBe(1999n);
    expect(hundredths('1E2')).toBe(10000n);
    expect(hundredths('0.10')).toBe(10n);
    expect(hundredths('1.005')).toBeNull();
    expect(hundredths('1e-999')).toBeNull();
    expect(readAmount(new JsonNumber('1.00000000000000001')).state).toBe('unreadable');
    expect(readAmount(new JsonNumber('-1')).state).toBe('unreadable');
    expect(readAmount(new JsonNumber('1e999999')).state).toBe('unreadable');
    expect(readDate('2026-12-14T22:51:29.6271797+02:00').state).toBe('value');
    expect(readDate('2026-02-29T00:00:00').state).toBe('unreadable');
    expect(readDate('2026-12-14').state).toBe('unreadable');
  });
});

describe('the transport', () => {
  const refused = () => Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' });
  it('proves "not sent" only from fetch\'s own TypeError around refused connects', () => {
    expect(provablyNotSent(new TypeError('fetch failed', { cause: refused() }))).toBe(true);
    expect(provablyNotSent(new TypeError('fetch failed', { cause: new AggregateError([refused(), refused()]) }))).toBe(true);
    class Sub extends TypeError {}
    expect(provablyNotSent(new Sub('fetch failed', { cause: refused() }))).toBe(false);
    const timeout = Object.assign(new DOMException('timed out', 'TimeoutError'), { errors: [refused()] });
    expect(provablyNotSent(timeout)).toBe(false);
    const lookalike = Object.assign(new Error('x'), { errors: [refused()] });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: lookalike }))).toBe(false);
    const getter = Object.defineProperty(new Error('x'), 'code', { get: () => 'ECONNREFUSED' });
    Object.assign(getter, { syscall: 'connect' });
    expect(provablyNotSent(new TypeError('fetch failed', { cause: getter }))).toBe(false);
    expect(provablyNotSent(new TypeError('fetch failed', { cause: Object.assign(refused(), { cause: new Error('later') }) }))).toBe(false);
  });

  it('writes RawIds as their digits and nothing else', () => {
    expect(requestJson({ a: new RawId('9007199254740993'), s: '\u0000rawid0\u0000' })).toBe('{"a":9007199254740993,"s":"\\u0000rawid0\\u0000"}');
    expect(() => new RawId('01')).toThrow();
  });
});
