import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerError } from '@nehorai/payments';
import { faultFetch, reply, TRANSPORT_FAULTS } from '@nehorai/payments-conformance';
import type { PendingPayment, RenewalRow } from '@nehorai/payments/core';
import { createSumitSubscriptionProvider, SumitBilling } from '../src/index.js';
import { businessError, envelope, listData } from './fixtures/sumit-billing.js';
import {
  liveOrdersAfterCancel,
  liveRecurringLater,
  liveRecurringToday,
  liveRecurringPaymentListed as row,
  liveRecurringPaymentWhole as whole,
  liveTokenDecline,
  liveLaterOrder,
  liveTodayOrder,
} from './fixtures/sumit-live.js';

const from = Date.parse('2026-12-14T00:00Z');
const to = Date.parse('2026-12-16T00:00Z');
const customerId = String(row.CustomerID);
const orderId = String(row.RecurringCustomerItemIDs[0]);
const terms = {
  customerId,
  paymentMethodId: String(row.PaymentMethod.ID),
  amountMinor: 100,
  currency: 'ILS',
  quantity: 1,
  dateStart: '2026-12-16',
  reference: 'app:sub:buyer.1',
};
const item = { name: 'Monthly', id: '55' };
const secret = 'test-only-secret';

function setup(...responses: Parameters<typeof faultFetch>[0]) {
  const send = vi.fn(faultFetch(responses).fetch);
  const billing = new SumitBilling({ companyId: 7, apiKey: secret, fetch: send });
  const provider = createSumitSubscriptionProvider(billing);
  const body = () => new Response(send.mock.calls[0]![1]!.body).text();
  return { send, billing, provider, body };
}

function pending(r: RenewalRow): PendingPayment {
  return {
    type: 'pending',
    id: 'sumit:7:' + r.payment.paymentId,
    account: { provider: 'sumit', merchantAccount: '7' },
    version: 1,
    customerId: r.payment.customerId!,
    seen: { payment: r.payment, shown: r.shown, shownAtMs: to, everSucceeded: false, decision: null },
    unattributedAlerted: false,
    recurringItemIds: r.recurringItemIds,
    firstSeenAtMs: to,
    nextCheckAtMs: to,
  };
}

async function readPair(listed: unknown, detail: unknown) {
  const { provider } = setup(reply(envelope(listData([listed]))));
  const list = await provider.listPayments(from, to);
  if (!list.ok) throw Error('listing failed');
  // A different worker gets just the stored record.
  const stored = JSON.parse(JSON.stringify(pending(list.value.items[0]!)));
  return setup(reply(envelope({ Payment: detail }))).provider.getPayment(stored);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(liveRecurringToday.Data.Payment.Date) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('standing order mutations', () => {
  it('sends the frozen terms once, with an exact decimal and the pinned method', async () => {
    const { provider, body, send } = setup(reply(liveRecurringLater));
    expect(await provider.createOrder({ ...terms, amountMinor: 9999999999, paymentMethodId: '9007199254740993' }, item)).toEqual({
      ok: true,
      value: { recurringItemId: String(liveLaterOrder.ID) },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const request = await body();
    expect(request).toContain('"PaymentMethod":{"ID":9007199254740993}');
    expect(request).toContain('"UnitPrice":99999999.99');
    expect(JSON.parse(request)).toMatchObject({
      Customer: { ID: row.CustomerID },
      Items: [{ Item: { Name: 'Monthly', ID: 55 }, Description: terms.reference, Quantity: 1, Currency: 0, Date_Start: terms.dateStart }],
    });
  });
  it.each([{ quantity: 2 }, { dateStart: '' }, { dateStart: '2026-12-15' }, { amountMinor: 1.5 }, { currency: 'bogus' }])(
    'refuses invalid terms %o before sending',
    async (change) => {
      const { provider, send } = setup();
      expect(await provider.createOrder({ ...terms, ...change }, item)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
      expect(send).not.toHaveBeenCalled();
    }
  );
  it('does not round an unsafe catalog id', async () => {
    const { provider, send } = setup();
    expect(await provider.createOrder(terms, { ...item, id: '9007199254740993' })).toMatchObject({ error: { kind: 'invalid_request' } });
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps the ids of a charge reported despite a future start', async () => {
    const { provider, send } = setup(reply(liveRecurringToday));
    expect(await provider.createOrder(terms, item)).toMatchObject({
      ok: false,
      error: {
        kind: 'unknown_outcome',
        retryable: false,
        evidence: {
          'Data.Payment.ID': String(row.ID),
          'Data.RecurringCustomerItemIDs': orderId,
          'Data.DocumentID': String(whole.DocumentID),
        },
      },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('cancels once for the owning customer without a lookup', async () => {
    const { provider, send, body } = setup(reply(envelope({})));
    expect(await provider.cancelOrder(orderId, customerId)).toEqual({ ok: true, value: {} });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await body())).toMatchObject({ Customer: { ID: row.CustomerID }, RecurringCustomerItemID: Number(orderId) });
  });
  it('refuses cancellation without the customer before sending', async () => {
    const { provider, send } = setup();
    expect(await provider.cancelOrder(orderId, '')).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(send).not.toHaveBeenCalled();
  });
  for (const operation of ['create', 'cancel']) {
    it.each([
      [reply('', 401), 'unauthorized'],
      [reply(liveRecurringToday, 403), 'unknown_outcome'],
      [reply('{'), 'unknown_outcome'],
      [reply(businessError(secret)), 'unknown_outcome'],
      [reply(envelope({ unexpected: 1 })), 'unknown_outcome'],
      [TRANSPORT_FAULTS[0]!.reply, 'not_sent'],
      [{ throws: () => new Error(secret) }, 'unknown_outcome'],
    ] as const)(operation + ' classifies an uncertain or refused call %#', async (response, kind) => {
      const { provider, send } = setup(response);
      const result = operation === 'create' ? await provider.createOrder(terms, item) : await provider.cancelOrder(orderId, customerId);
      expect(result).toMatchObject({ ok: false, error: { kind } });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(send).toHaveBeenCalledTimes(1);
    });
  }
  it.each(['not_found', 'rejected'] as const)('preserves evidence for unexpected %s', async (kind) => {
    const { billing, provider } = setup();
    const evidence = { id: '123' };
    vi.spyOn(billing, 'subscribeOnSavedMethod').mockResolvedValue(providerError(kind, 'unexpected', { evidence }));
    expect(await provider.createOrder(terms, item)).toMatchObject({ error: { kind: 'unknown_outcome', evidence } });
  });
});

describe('standing order listings', () => {
  it('includes inactive, unmatched and pending items, with dates unchanged', async () => {
    const { provider, body } = setup(reply(liveOrdersAfterCancel));
    expect(await provider.listOrders(customerId)).toEqual({
      ok: true,
      value: [
        { ...expectOrder(liveTodayOrder), status: 'canceled', providerStatus: 1 },
        { ...expectOrder(liveLaterOrder), status: 'pending_first_payment', providerStatus: 12 },
      ],
    });
    expect(JSON.parse(await body())).toMatchObject({ IncludeInactive: true, Customer: { ID: row.CustomerID } });
  });
  it('says when the customer canceled at SUMIT', async () => {
    const { provider } = setup(reply(envelope({ RecurringItems: [{ ...liveTodayOrder, Status: 13 }] })));
    expect(await provider.listOrders(customerId)).toMatchObject({ value: [{ status: 'canceled', providerStatus: 13, canceledBy: 'customer' }] });
  });
  function expectOrder(i: typeof liveTodayOrder) {
    return { id: String(i.ID), dateStart: i.Date_Start, amountMinor: 100, quantity: 1, currency: null, description: i.Description };
  }
  it.each([{ RecurringItems: [liveTodayOrder, { ID: 'bad' }] }, { RecurringItems: [], HasNextPage: true }, null])(
    'rejects incomplete answers %#',
    async (data) => {
      expect(await setup(reply(envelope(data))).provider.listOrders(customerId)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    }
  );
});

describe('account payments', () => {
  it('maps definite approvals and clean declines on a complete page', async () => {
    const decline = { ...liveTokenDecline, Date: row.Date, RecurringCustomerItemIDs: [77] };
    const { provider } = setup(reply(envelope(listData([whole, decline]))));
    expect(await provider.listPayments(from, to)).toMatchObject({
      value: { complete: true, items: [{ shown: 'succeeded' }, { shown: 'declined', recurringItemIds: ['77'] }] },
    });
  });
  it('keeps uncertain rows, references and offsets, even on an incomplete page', async () => {
    const dubious = { ...liveTokenDecline, Status: '000', ExternalIdentifier: 'other', Date: row.Date };
    const { provider } = setup(reply(envelope(listData([row, dubious, null], true))));
    expect(await provider.listPayments(from, to)).toMatchObject({
      ok: true,
      value: {
        complete: false,
        items: [
          { shown: 'unsure', reference: null, recurringItemIds: [orderId], payment: { amountMinor: 100, date: row.Date, customerId } },
          { shown: 'unsure', reference: 'other', recurringItemIds: [], payment: { customerId: String(dubious.CustomerID) } },
        ],
      },
    });
  });
  it('tracks an identifiable malformed payment until a readable listing', async () => {
    const broken = { ...row, ValidPayment: 'yes' };
    const { provider } = setup(reply(envelope(listData([broken]))));
    expect(await provider.listPayments(from, to)).toMatchObject({
      value: {
        complete: false,
        items: [
          { shown: 'unsure', recurringItemIds: [orderId], payment: { paymentId: String(row.ID), customerId, amountMinor: 100, currency: 'ILS' } },
        ],
      },
    });
    expect(await readPair(broken, whole)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });
  it('waits for an unambiguous listing when the same id appears twice', async () => {
    const { provider, send } = setup(reply(envelope(listData([row, { ...row, Amount: 5 }]))));
    const list = await provider.listPayments(from, to);
    if (!list.ok) throw Error('listing failed');
    expect(list.value.complete).toBe(false);
    expect(list.value.items).toHaveLength(2);
    for (const r of list.value.items) expect(await provider.getPayment(pending(r))).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('a single unreadable row prevents a complete listing', async () => {
    const { provider } = setup(reply(envelope(listData([row, null]))));
    expect(await provider.listPayments(from, to)).toMatchObject({ value: { complete: false } });
  });
  it.each([true, false])('reads the next page and preserves the first on failure (success %s)', async (success) => {
    const first = Array.from({ length: 1000 }, (_, i) => ({ ...row, ID: i + 1 }));
    const { provider, send } = setup(reply(envelope(listData(first, true))), success ? reply(envelope(listData([row]))) : reply('', 500));
    const result = await provider.listPayments(from, to);
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.ok && result.value.complete).toBe(success);
    expect(result.ok && result.value.items.length).toBe(success ? 1001 : 1000);
  });
  it('completes a recorded payment from the stored row', async () => {
    expect(await readPair(row, whole)).toMatchObject({
      ok: true,
      value: {
        shown: 'succeeded',
        reference: null,
        recurringItemIds: [orderId],
        payment: { amountMinor: 100, paymentMethodId: terms.paymentMethodId, documentId: String(whole.DocumentID), date: row.Date },
      },
    });
  });
  it('accepts a clean decline naming an order', async () => {
    expect(await readPair({ ...liveTokenDecline, RecurringCustomerItemIDs: [77] }, liveTokenDecline)).toMatchObject({
      value: { shown: 'declined', recurringItemIds: ['77'] },
    });
  });
  it.each([
    { Amount: 1.01 },
    { CustomerID: 5 },
    { ExternalIdentifier: 'different' },
    { RecurringCustomerItemIDs: [5] },
    { AuthNumber: null },
    { PaymentMethod: { ...whole.PaymentMethod, ID: 5 } },
  ])('returns contradictions for %o', async (change) => {
    expect(await readPair(row, { ...whole, ...change })).toMatchObject({ ok: true, value: { shown: 'contradictory' } });
  });
  it('stores no card details, so a card renewed under the same method id still matches', async () => {
    const { provider } = setup(reply(envelope(listData([row]))));
    const list = await provider.listPayments(from, to);
    const evidence = list.ok ? list.value.items[0]!.payment.listingEvidence! : '';
    expect(JSON.parse(evidence).paymentMethod).toMatchObject({ id: terms.paymentMethodId, lastDigits: null, expirationMonth: null, expirationYear: null });
    const renewed = { ...whole, PaymentMethod: { ...whole.PaymentMethod, CreditCard_LastDigits: '1122' } };
    expect(await readPair(row, renewed)).toMatchObject({ value: { shown: 'succeeded' } });
  });
  it('reports malformed reads as errors', async () => {
    expect(await readPair(row, { ...whole, Amount: '1' })).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    expect(await setup(reply(envelope({ Payments: [] }))).provider.listPayments(from, to)).toMatchObject({
      ok: false,
      error: { kind: 'unavailable' },
    });
  });
});

describe('active payment method', () => {
  it('reads only the active id and sends an exact customer id', async () => {
    const method = { ID: 55, CustomerID: 123, Type: 1, CreditCard_Token: 'fake-token', CreditCard_CitizenID: 'fake-citizen' };
    const f = setup(reply(envelope({ PaymentMethod: method, InactivePaymentMethods: null })));
    expect(await f.provider.activePaymentMethod('123')).toEqual({ ok: true, value: '55' });
    expect(String(f.send.mock.calls[0][0])).toMatch(/\/billing\/paymentmethods\/getforcustomer\/$/);
    expect(JSON.parse(await f.body())).toMatchObject({ Customer: { ID: 123 }, IncludeInactive: false });
  });

  it('distinguishes an explicit null from malformed or foreign methods', async () => {
    const read = (data: Record<string, unknown>) => setup(reply(envelope(data))).billing.getActivePaymentMethodId('123');
    expect(await read({ PaymentMethod: null, InactivePaymentMethods: null })).toEqual({ ok: true, value: null });
    for (const PaymentMethod of [undefined, [], 1, { ID: 11 }, { CustomerID: 123 }, { CustomerID: 123, ID: '55' },
      { ID: 55, CustomerID: 1, CreditCard_Token: 'fake-token' }]) {
      const result = await read({ PaymentMethod });
      expect(result).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
      expect(JSON.stringify(result)).not.toContain('fake-token');
    }
  });

  it('rejects invalid ids locally and suppresses provider error text', async () => {
    const f = setup(reply({ Status: 1, Data: null, UserErrorMessage: 'fake-sensitive', TechnicalErrorDetails: null }));
    expect(await f.provider.activePaymentMethod('0')).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
    expect(f.send).not.toHaveBeenCalled();
    const result = await f.provider.activePaymentMethod('1');
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected', providerCode: '1' } });
    expect(JSON.stringify(result)).not.toContain('fake-sensitive');
  });
});
