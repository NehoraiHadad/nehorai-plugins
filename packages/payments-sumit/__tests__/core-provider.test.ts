import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideCheckout, openCheckout, type Shown } from '@nehorai/payments/core';
import { faultFetch, reply } from '@nehorai/payments-conformance';
import {
  SumitBilling, checkoutOutcome, createSumitCheckoutProvider,
  type CheckoutPayments, type SumitBillingPayment, type SumitPage, type UnreadRow,
} from '../src/index.js';
import { listingToObservation } from '../src/billing/core-provider.js';
import { AMOUNT, CUSTOMER_ID, REFERENCE, businessError, envelope, listData, technicalError } from './fixtures/sumit-billing.js';
import {
  DECLINED_PAGE_REFERENCE,
  EXPIRED_PAGE_REFERENCE,
  liveBeginRedirect,
  liveBillingApproval,
  liveBillingApprovalListed,
  liveBillingDecline,
  liveTokenDecline,
  livePaidPaymentsList,
  livePaymentsList,
  liveRecurringPaymentListed,
} from './fixtures/sumit-live.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const ACCOUNT = { provider: 'sumit', merchantAccount: '7' };
const OPENED_AT_MS = Date.parse('2026-12-14T21:20:01Z');
const OBSERVE_AT_MS = Date.parse('2026-12-15T06:58:48Z');


function checkout(reference = REFERENCE, validForMs = HOUR_MS) {
  const opened = openCheckout({
    app: 'sc', account: ACCOUNT, latest: null, nowMs: OPENED_AT_MS, validForMs,
    order: { id: 'ord-1', kind: 'credits', subjectId: 'user-1', ...AMOUNT, latePayment: 'grant', details: {} },
  });
  if (opened.status !== 'open') throw new Error('expected an open checkout');
  return { ...opened.checkout, reference };
}

const page: SumitPage = {
  customer: { externalIdentifier: 'user-1', name: 'Dana', email: 'd@example.test' },
  items: [{ name: 'Credits', unitAmountMinor: 50, quantity: 2 }],
  redirectUrl: 'https://app.test/billing/return',
};

function recorded(...responses: unknown[]) {
  const { fetch } = faultFetch(responses.map((body) => reply(body)));
  const send = vi.fn(fetch);
  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: send });
  const provider = createSumitCheckoutProvider(billing, { now: () => OBSERVE_AT_MS });
  const request = () => new Response(send.mock.calls[0]![1]!.body).json();
  const observe = async (c: ReturnType<typeof checkout>) => (await provider.observe([c]))(c);
  return { provider, billing, send, request, observe };
}

afterEach(() => { vi.useRealTimers(); });

describe('keepAlive', () => {
  it('uses one authenticated first page for a single instant, even if more pages are offered', async () => {
    const { provider, send, request } = recorded(envelope(listData([], true)));
    expect(provider.account).toEqual({ provider: 'sumit', merchantAccount: '7' });
    expect(await provider.keepAlive!()).toEqual({ ok: true, value: undefined });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatch(/\/billing\/payments\/list\/$/);
    const instant = new Date(OBSERVE_AT_MS).toISOString();
    expect(await request()).toEqual({
      Credentials: { CompanyID: 7, APIKey: 'test' }, Date_From: instant, Date_To: instant, StartIndex: 0,
    });
  });

  it('preserves a refusal and distinguishes a failed read', async () => {
    const { provider } = recorded(businessError('quota reached'), technicalError());
    expect(await provider.keepAlive!()).toMatchObject({ error: { kind: 'rejected', message: expect.stringContaining('quota reached') } });
    expect(await provider.keepAlive!()).toMatchObject({ error: { kind: 'unavailable' } });
  });
});

describe('openPage', () => {
  it.each([[1, 1], [HOUR_MS + 1, 2], [241 * HOUR_MS, 240]])('rounds %i ms to %i hours and uses the answer time', async (duration, hours) => {
    const answered = OPENED_AT_MS + 5000;
    vi.useFakeTimers({ toFake: ['Date'], now: answered });
    const { provider, request } = recorded(liveBeginRedirect);
    const result = await provider.openPage(checkout(REFERENCE, duration), page);
    expect(await request()).toMatchObject({ ExternalIdentifier: REFERENCE, ExpirationHours: hours, PreventSavingPaymentMethod: true });
    expect(result).toEqual({ ok: true, value: { ...AMOUNT, url: liveBeginRedirect.Data.RedirectURL, expiresAtMs: answered + hours * HOUR_MS } });
  });

  it.each([[undefined, 'subscription_first', false], [false, 'subscription_first', false], [true, 'credits', false], [false, 'credits', true]] as const)(
    'saveCard %s on a %s order prevents saving: %s',
    async (saveCard, kind, prevented) => {
      const { provider, request } = recorded(liveBeginRedirect);
      const opened = checkout();
      await provider.openPage({ ...opened, order: { ...opened.order, kind } }, { ...page, saveCard });
      expect(await request()).toMatchObject({ PreventSavingPaymentMethod: prevented });
    }
  );

  it('refuses mismatched totals and currencies before sending', async () => {
    const { provider, send } = recorded();
    for (const input of [{ ...page, currency: 'USD' as const }, { ...page, items: [{ name: 'Credits', unitAmountMinor: 99 }] }]) {
      expect(await provider.openPage(checkout(), input)).toMatchObject({ error: { kind: 'invalid_request' } });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('passes through validation errors and treats an unavailable answer as non-retryable', async () => {
    const { provider } = recorded(technicalError());
    expect(await provider.openPage(checkout(), { ...page, redirectUrl: 'bad' })).toMatchObject({ error: { kind: 'invalid_request' } });
    expect(await provider.openPage(checkout(), page)).toMatchObject({ error: { kind: 'unknown_outcome', retryable: false, providerCode: '2' } });
  });
});

it('contains exceptions from both billing calls', async () => {
  const { billing, provider, observe } = recorded();
  vi.spyOn(billing, 'beginCheckout').mockRejectedValue(new Error());
  vi.spyOn(billing, 'listCheckouts').mockRejectedValue(new Error());
  expect(await provider.openPage(checkout(), page)).toMatchObject({ error: { kind: 'unknown_outcome' } });
  expect(await observe(checkout())).toEqual({ status: 'unreadable', readAtMs: OBSERVE_AT_MS });
});

describe('observe with recorded SUMIT responses', () => {
  it('lists with a day on both sides and ignores other references', async () => {
    const { observe, request } = recorded(livePaymentsList);
    expect(await observe(checkout(EXPIRED_PAGE_REFERENCE))).toEqual({
      status: 'read', readAtMs: OBSERVE_AT_MS, complete: true, payments: [],
    });
    expect(await request()).toMatchObject({
      Date_From: new Date(OPENED_AT_MS - DAY_MS).toISOString(),
      Date_To: new Date(OBSERVE_AT_MS + DAY_MS).toISOString(),
    });
  });

  it('fulfils the approval confirmed by payments/get after a decline', async () => {
    const { observe } = recorded(livePaidPaymentsList, envelope({ Payment: liveBillingApproval }));
    const before = checkout(DECLINED_PAGE_REFERENCE);
    const obs = await observe(before);
    expect(obs).toMatchObject({
      complete: true,
      payments: [
        { shown: 'declined', payment: { paymentId: '2756977053', documentId: null } },
        { shown: 'succeeded', payment: {
          ...AMOUNT, paymentId: '2757603165', customerId: '2756972686', paymentMethodId: '2757603145',
          documentId: '2757603222', date: '2026-12-15T08:56:59+02:00',
        } },
      ],
    });
    expect(decideCheckout(before, obs, OBSERVE_AT_MS).checkout.winningPaymentId).toBe('2757603165');
  });

  it.each([technicalError(), envelope({ Payment: { ...liveBillingApproval, Amount: 2 } })])('keeps an unconfirmed approval visible', async (answer) => {
    const { observe } = recorded(livePaidPaymentsList, answer);
    expect(await observe(checkout(DECLINED_PAGE_REFERENCE))).toMatchObject({
      complete: false, payments: [{ shown: 'declined' }, { shown: 'unsure', payment: { paymentId: '2757603165' } }],
    });
  });

  it('closes another customer’s checkout unpaid beside a renewal decline (not recorded)', async () => {
    const renewal = { ...liveTokenDecline, RecurringCustomerItemIDs: [77] };
    const { observe } = recorded(envelope(listData([liveBillingDecline, renewal])));
    const before = checkout(DECLINED_PAGE_REFERENCE);
    const obs = await observe(before);
    expect(obs).toMatchObject({
      complete: true, payments: [{ shown: 'declined', payment: { customerId: String(liveBillingDecline.CustomerID) } }],
    });
    expect(decideCheckout(before, obs, OBSERVE_AT_MS).checkout.closedReason).toBe('unpaid');
  });

  it('excludes a renewal that contradicts itself: whatever it is, the page did not take it (not recorded)', async () => {
    const renewal = { ...liveTokenDecline, RecurringCustomerItemIDs: [77], AuthNumber: '123' };
    const { observe } = recorded(envelope(listData([renewal])));
    expect(await observe(checkout())).toMatchObject({ complete: true, payments: [] });
  });

  it('excludes standing order payments', async () => {
    const { observe } = recorded(envelope(listData([liveBillingApprovalListed, liveRecurringPaymentListed])), envelope({ Payment: liveBillingApproval }));
    expect(await observe(checkout(DECLINED_PAGE_REFERENCE))).toMatchObject({
      complete: true, payments: [{ shown: 'succeeded', payment: { paymentId: '2757603165' } }],
    });
  });
});

const WINDOW = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') };

function fact(over: Partial<SumitBillingPayment> = {}): SumitBillingPayment {
  return {
    paymentId: '1',
    customerId: CUSTOMER_ID,
    validPayment: true,
    status: 'succeeded',
    amount: AMOUNT,
    reference: REFERENCE,
    documentId: '10',
    authNumber: '0494114',
    date: '2026-12-15T08:56:59+02:00',
    paymentMethod: {
      id: '2757603145',
      type: 'credit_card',
      lastDigits: '9154',
      expirationMonth: 5,
      expirationYear: 2031,
    },
    recurringItemIds: [],
    providerStatus: '000',
    providerStatusDescription: ' (קוד 000)',
    ...over,
  };
}

function declinedFact(id = '2', over: Partial<SumitBillingPayment> = {}): SumitBillingPayment {
  return fact({
    paymentId: id,
    validPayment: false,
    status: 'failed',
    documentId: null,
    authNumber: null,
    providerStatus: '003',
    providerStatusDescription: ' (קוד 003)',
    ...over,
  });
}

function baseListing(over: Partial<CheckoutPayments> = {}): CheckoutPayments {
  return {
    listedFrom: new Date(OBSERVE_AT_MS),
    window: WINDOW,
    complete: true,
    unread: [],
    attempts: [],
    unattributed: [],
    ...over,
  };
}

type PinCase = [
  name: string, listing: Partial<CheckoutPayments>, outcome: ReturnType<typeof checkoutOutcome>['status'],
  complete: boolean | null, shown: [string, Shown][],
];

const approved = fact();
const declined = declinedFact();
const other = fact({ paymentId: '2' });
const unattributed = [fact({ paymentId: '9', reference: null })];
const unread = (paymentId: string | null, ours: UnreadRow['ours'] = 'no', amountMinor: number | null = null): UnreadRow => ({ paymentId, ours, amountMinor, currency: 'ILS' });
const cases: PinCase[] = [
  ['empty complete listing', {}, 'not_paid', true, []],
  ['only a clean declined attempt', { attempts: [declined] }, 'not_paid', true, [['2', 'declined']]],
  ['one clean valid attempt of exact amount', { attempts: [approved] }, 'paid', true, [['1', 'succeeded']]],
  ['one clean valid attempt plus one clean declined attempt',
    { attempts: [declined, approved] },
    'paid', true, [['2', 'declined'], ['1', 'succeeded']]],
  ['one clean valid attempt of wrong amount',
    { attempts: [fact({ amount: { amountMinor: 200, currency: 'ILS' } })] },
    'paid_wrong_amount', true, [['1', 'succeeded']]],
  ['one clean valid attempt of wrong currency',
    { attempts: [fact({ amount: { amountMinor: 100, currency: 'GBP' } })] },
    'paid_wrong_amount', true, [['1', 'succeeded']]],
  ['two clean valid attempts (double charge)',
    { attempts: [approved, other] },
    'paid_more_than_once', true, [['1', 'succeeded'], ['2', 'succeeded']]],
  ['identical duplicate of one valid attempt in complete listing', { attempts: [approved, approved] }, 'paid', true, [['1', 'succeeded']]],
  ['incomplete listing (cut short / overlap), empty', { complete: false }, 'unknown', false, []],
  ['incomplete listing shadows a valid attempt', { complete: false, attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['incomplete listing shadows a declined attempt', { complete: false, attempts: [declined] }, 'unknown', false, [['2', 'unsure']]],
  ['unreadable row without foreign id (may be ours), empty', { unread: [unread(null)] }, 'unknown', false, []],
  ['unreadable row without foreign id shadows every attempt',
    { unread: [unread(null)], attempts: [approved, declined] },
    'unknown', false, [['1', 'unsure'], ['2', 'unsure']]],
  ['an unread row names our attempt (payments/get failed or unreadable version)',
    { unread: [unread('1')], attempts: [approved] },
    'unknown', false, [['1', 'unsure']]],
  ['an unread row names one of two attempts',
    { unread: [unread('2')], attempts: [approved, other] },
    'unknown', false, [['1', 'succeeded'], ['2', 'unsure']]],
  ['unreadable foreign row alone',
    { unread: [unread('9')], attempts: [] },
    'not_paid', true, []],
  ['unreadable foreign row with a decline',
    { unread: [unread('9')], attempts: [declined] },
    'not_paid', true, [['2', 'declined']]],
  ['unreadable foreign row with an approval',
    { unread: [unread('9')], attempts: [approved] },
    'paid', true, [['1', 'succeeded']]],
  ['unreadable foreign row with two approvals',
    { unread: [unread('9')], attempts: [approved, other] },
    'paid_more_than_once', true, [['1', 'succeeded'], ['2', 'succeeded']]],
  ['unread row of another amount alone', { unread: [unread('9', 'by_total', 200)] }, 'not_paid', true, []],
  ['unread row of our total alone', { unread: [unread('9', 'by_total', 100)] }, 'unknown', false, []],
  ['unread row of an unknown amount shadows an approval',
    { unread: [unread('9', 'by_total', null)], attempts: [approved] },
    'unknown', false, [['1', 'unsure']]],
  ['unread row of another amount names our attempt',
    { unread: [unread('1', 'by_total', 200)], attempts: [approved] },
    'unknown', false, [['1', 'unsure']]],
  ['a listing that does not say what its unread rows are', { unread: undefined as never, attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['unread row of our total names our attempt',
    { unread: [unread('9'), unread('1', 'by_total', 100)], attempts: [approved] },
    'unknown', false, [['1', 'unsure']]],
  ['unread row under our reference, whatever its amount', { unread: [unread('9', 'maybe', 200)] }, 'unknown', false, []],
  ['unread row whose id is not in form', { unread: [unread('01')], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['unattributed payment without our reference, empty attempts', { unattributed }, 'unknown', false, []],
  ['unattributed payment alongside a declined attempt', { attempts: [declined], unattributed }, 'unknown', false, [['2', 'declined']]],
  ['unattributed payment alongside an approval',
    { attempts: [approved], unattributed },
    'unknown', false, [['1', 'succeeded']]],
  ['same payment id in attempts and unattributed (two references)',
    { attempts: [fact({ reference: REFERENCE })], unattributed: [fact({ reference: 'sc:other' })] },
    'unknown', false, [['1', 'unsure']]],
  ['two differing versions of the same payment id in attempts',
    { attempts: [declinedFact('1'), approved] },
    'unknown', false, [['1', 'unsure']]],
  ['listed valid payment without payments/get (no authNumber)',
    { attempts: [fact({ authNumber: null, status: 'unknown' })] },
    'unknown', false, [['1', 'unsure']]],
  ['valid payment with tampered status=succeeded but no authNumber',
    { attempts: [fact({ authNumber: null, status: 'succeeded' })] },
    'unknown', false, [['1', 'unsure']]],
  ['valid payment with decline issuer status',
    { attempts: [fact({ providerStatus: '003', status: 'unknown' })] },
    'unknown', false, [['1', 'unsure']]],
  ['valid payment with unexpected status description',
    { attempts: [fact({ providerStatusDescription: ' (קוד 003)', status: 'unknown' })] },
    'unknown', false, [['1', 'unsure']]],
  ['declined payment with an authorization number',
    { attempts: [declinedFact('2', { authNumber: '123', status: 'unknown' })] },
    'unknown', false, [['2', 'unsure']]],
  ['declined payment of a non-card payment method',
    { attempts: [declinedFact('2', { paymentMethod: { id: '5', type: 'direct_debit', lastDigits: null, expirationMonth: null, expirationYear: null }, status: 'unknown' })] },
    'unknown', false, [['2', 'unsure']]],
  ['declined payment whose stated status lies as succeeded',
    { attempts: [declinedFact('2', { status: 'succeeded' })] },
    'unknown', false, [['2', 'unsure']]],
  ['attempt belonging to a standing order', { attempts: [fact({ recurringItemIds: ['77'] })] }, 'unknown', false, [['1', 'unsure']]],
  ['attempt dated outside the listing window', { attempts: [fact({ date: '2001-01-01T00:00:00Z' })] }, 'unknown', false, [['1', 'unsure']]],
  ['attempt with zoneless date', { attempts: [fact({ date: '2026-12-15T10:00:00' })] }, 'unknown', false, [['1', 'unsure']]],
  ['attempts naming two different customers (both declined)',
    { attempts: [declinedFact('1', { customerId: '10' }), declinedFact('2', { customerId: '20' })] },
    'unknown', false, [['1', 'declined'], ['2', 'declined']]],
  ['attempts naming two different customers (valid + declined)',
    { attempts: [fact({ customerId: '10' }), declinedFact('2', { customerId: '20' })] },
    'unknown', false, [['1', 'succeeded'], ['2', 'declined']]],
  ['duplicate id versions carrying different customers alongside a valid attempt',
    { attempts: [declinedFact('1', { customerId: '10' }), declinedFact('1', { customerId: '20' }), fact({ paymentId: '3', customerId: '10' })] },
    'unknown', false, [['1', 'unsure'], ['1', 'unsure'], ['3', 'succeeded']]],
  ['invalid listedFrom date', { listedFrom: new Date(Number.NaN) }, 'unknown', null, []],
  ['malformed payment fact in attempts',
    { attempts: [{ ...fact(), authNumber: undefined } as unknown as SumitBillingPayment] },
    'unknown', null, []],
  ['malformed sibling', { attempts: [approved, {} as SumitBillingPayment] }, 'unknown', false, [['1', 'unsure']]],
  ['contradicted sibling', { attempts: [approved, fact({ paymentId: '2', authNumber: null })] },
    'unknown', false, [['1', 'succeeded'], ['2', 'unsure']]],
];

it.each(cases)('%s', (_, input, outcome, complete, shown) => {
  const listing = baseListing(input);
  expect(checkoutOutcome(listing, AMOUNT).status).toBe(outcome);
  const obs = listingToObservation(listing, AMOUNT);
  expect(obs.status === 'read' ? obs.complete : null).toBe(complete);
  if (obs.status === 'read') expect(obs.payments.map(({ payment, shown }) => [payment.paymentId, shown])).toEqual(shown);
  const decision = decideCheckout(checkout(), obs, OBSERVE_AT_MS).checkout;
  expect(decision.closedReason === 'unpaid').toBe(outcome === 'not_paid');
  // Core fulfils a definite matching payment even beside uncertainty or a second charge.
  const grants = outcome === 'paid' || outcome === 'paid_more_than_once' ||
    (outcome === 'unknown' && shown.some(([, status]) => status === 'succeeded') && decision.customerIds.length === 1);
  expect(decision.state === 'paid').toBe(grants);
  if (new Set(listing.attempts.map((p) => p.customerId)).size > 1) expect(decision.state).not.toBe('paid');
});

it('remembers a customer conflict even when only one version appears on the next read', () => {
  const first = baseListing({ attempts: [approved, fact({ customerId: '20' })] });
  const seen = decideCheckout(checkout(), listingToObservation(first, AMOUNT), OBSERVE_AT_MS).checkout;
  expect(seen.customerIds).toContain('20');
  const later = listingToObservation(baseListing({ attempts: [approved] }), AMOUNT, OBSERVE_AT_MS + 1);
  expect(decideCheckout(seen, later, OBSERVE_AT_MS + 1).checkout.state).not.toBe('paid');
});

it.each([
  ['an approval without an authorization number', [fact({ authNumber: null, status: 'unknown' })]],
  ['an approval and decline naming different customers', [approved, declinedFact('2', { customerId: '20' })]],
] as const)('hands %s to a person by the end of the watch', (_, attempts) => {
  const before = checkout();
  const at = before.page.expiresAtMs + 7 * DAY_MS;
  const observation = listingToObservation(baseListing({ attempts: [...attempts] }), AMOUNT, at);
  expect(observation).toMatchObject({ status: 'read', complete: false });
  const decision = decideCheckout(before, observation, at);
  expect(decision.checkout).toMatchObject({ state: 'closed', closedReason: 'held', winningPaymentId: null });
  expect(decision.writes).toContainEqual(expect.objectContaining({
    type: 'payment', disposition: expect.objectContaining({ status: 'held', hold: expect.objectContaining({ reason: 'unclear' }) }),
  }));
});
