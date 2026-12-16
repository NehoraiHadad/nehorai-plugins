import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideCheckout, openCheckout, type Shown } from '@nehorai/payments/core';
import { faultFetch, reply } from '@nehorai/payments-conformance';
import {
  SumitBilling, checkoutOutcome, createSumitCheckoutProvider,
  type CheckoutPayments, type SumitBillingPayment, type SumitPage, type UnreadRow,
} from '../src/index.js';
import { listingToObservation } from '../src/billing/core-provider.js';
import { AMOUNT, CUSTOMER_ID, REFERENCE, envelope, listData, technicalError } from './fixtures/sumit-billing.js';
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
const ACCOUNT = { provider: 'sumit', merchantAccount: 'test-org' };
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
  return { provider, billing, send, request };
}

afterEach(() => { vi.useRealTimers(); });

describe('openPage', () => {
  it.each([[1, 1], [HOUR_MS + 1, 2], [241 * HOUR_MS, 240]])('rounds %i ms to %i hours and uses the answer time', async (duration, hours) => {
    const answered = OPENED_AT_MS + 5000;
    vi.useFakeTimers({ toFake: ['Date'], now: answered });
    const { provider, request } = recorded(liveBeginRedirect);
    const result = await provider.openPage(checkout(REFERENCE, duration), page);
    expect(await request()).toMatchObject({ ExternalIdentifier: REFERENCE, ExpirationHours: hours, PreventSavingPaymentMethod: true });
    expect(result).toEqual({ ok: true, value: { ...AMOUNT, url: liveBeginRedirect.Data.RedirectURL, expiresAtMs: answered + hours * HOUR_MS } });
  });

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
  const { billing, provider } = recorded();
  vi.spyOn(billing, 'beginCheckout').mockRejectedValue(new Error());
  vi.spyOn(billing, 'findPaymentsByReference').mockRejectedValue(new Error());
  expect(await provider.openPage(checkout(), page)).toMatchObject({ error: { kind: 'unknown_outcome' } });
  expect(await provider.observe(checkout())).toEqual({ status: 'unreadable', readAtMs: OBSERVE_AT_MS });
});

describe('observe with recorded SUMIT responses', () => {
  it('lists with a day on both sides and ignores other references', async () => {
    const { provider, request } = recorded(livePaymentsList);
    expect(await provider.observe(checkout(EXPIRED_PAGE_REFERENCE))).toEqual({
      status: 'read', readAtMs: OBSERVE_AT_MS, complete: true, payments: [], listedElsewhere: expect.any(Array),
    });
    expect(await request()).toMatchObject({
      Date_From: new Date(OPENED_AT_MS - DAY_MS).toISOString(),
      Date_To: new Date(OBSERVE_AT_MS + DAY_MS).toISOString(),
    });
  });

  it('fulfils the approval confirmed by payments/get after a decline', async () => {
    const { provider } = recorded(livePaidPaymentsList, envelope({ Payment: liveBillingApproval }));
    const before = checkout(DECLINED_PAGE_REFERENCE);
    const obs = await provider.observe(before);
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
    const { provider } = recorded(livePaidPaymentsList, answer);
    expect(await provider.observe(checkout(DECLINED_PAGE_REFERENCE))).toMatchObject({
      complete: false, payments: [{ shown: 'declined' }, { shown: 'unsure', payment: { paymentId: '2757603165' } }],
    });
  });

  it('closes another customer’s checkout unpaid beside a renewal decline (not recorded)', async () => {
    const renewal = { ...liveTokenDecline, RecurringCustomerItemIDs: [77] };
    const { provider } = recorded(envelope(listData([liveBillingDecline, renewal])));
    const before = checkout(DECLINED_PAGE_REFERENCE);
    const obs = await provider.observe(before);
    expect(obs).toMatchObject({
      complete: true, payments: [{ shown: 'declined', payment: { customerId: String(liveBillingDecline.CustomerID) } }],
    });
    expect(decideCheckout(before, obs, OBSERVE_AT_MS).checkout.closedReason).toBe('unpaid');
  });

  it('excludes a renewal that contradicts itself: whatever it is, the page did not take it (not recorded)', async () => {
    const renewal = { ...liveTokenDecline, RecurringCustomerItemIDs: [77], AuthNumber: '123' };
    const { provider } = recorded(envelope(listData([renewal])));
    expect(await provider.observe(checkout())).toMatchObject({ complete: true, payments: [] });
  });

  it('excludes standing order payments', async () => {
    const { provider } = recorded(envelope(listData([liveBillingApprovalListed, liveRecurringPaymentListed])), envelope({ Payment: liveBillingApproval }));
    expect(await provider.observe(checkout(DECLINED_PAGE_REFERENCE))).toMatchObject({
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
    elsewhereIds: [],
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
const unread = (paymentId: string | null, ours: UnreadRow['ours'] = 'no', amountMinor: number | null = null): UnreadRow => ({ paymentId, ours, amountMinor, currency: 'ILS', customerId: null, date: null });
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
  ['unread row in a currency SUMIT does not report', { unread: [{ ...unread('9', 'by_total', 100), currency: 'ils' }], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['an id past int64', { elsewhereIds: ['9223372036854775808'], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a payment listed twice elsewhere', { elsewhereIds: ['9', '9'], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a window that ends before it begins', { window: { from: WINDOW.to, to: WINDOW.from }, attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['unread row whose id is not in form', { unread: [unread('01')], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a hole in the unread rows', { unread: new Array(1), attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a listing that does not say whose the other payments are', { elsewhereIds: undefined as never, attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a payment listed elsewhere names our attempt', { elsewhereIds: ['1'], attempts: [approved] }, 'unknown', false, [['1', 'unsure']]],
  ['a payment of another amount dated outside the window',
    { unattributed: [fact({ paymentId: '9', reference: null, amount: { amountMinor: 200, currency: 'ILS' }, date: '2001-01-01T00:00:00Z' })] },
    'unknown', false, []],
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

describe('a payment seen as ours that a later listing shows as not ours', () => {
  const LATER_MS = OBSERVE_AT_MS + 2 * DAY_MS;
  const ours = { ...liveBillingApprovalListed, ID: 1, ExternalIdentifier: REFERENCE };
  const observing = (billing: SumitBilling, atMs: number) => createSumitCheckoutProvider(billing, { now: () => atMs });
  const answering = (...bodies: unknown[]) => new SumitBilling({ companyId: 7, apiKey: 'test', fetch: faultFetch(bodies.map((body) => reply(body))).fetch });

  /** Closed unpaid, then an approval appears beside a payment that may be ours: nothing is decided yet. */
  async function waiting() {
    const closed = decideCheckout(checkout(), await observing(answering(envelope(listData([]))), LATER_MS).observe(checkout()), LATER_MS).checkout;
    expect(closed.closedReason).toBe('unpaid');
    const stranger = { ...ours, ID: 9, ExternalIdentifier: null };
    const whole = envelope({ Payment: { ...liveBillingApproval, ID: 1, ExternalIdentifier: REFERENCE } });
    const second = await observing(answering(envelope(listData([ours, stranger])), whole), LATER_MS + 1).observe(closed);
    const checkout2 = decideCheckout(closed, second, LATER_MS + 1).checkout;
    expect(checkout2).toMatchObject({ state: 'closed', payments: [{ shown: 'succeeded', decision: null }] });
    return checkout2;
  }

  it.each([
    ['under another reference', { ...ours, ExternalIdentifier: 'sc:other' }],
    ['under another reference, not read whole', { ...ours, ExternalIdentifier: 'sc:other', Extra: 1 }],
    ['of another amount, without a reference', { ...ours, ExternalIdentifier: null, Amount: 10 }],
    ['of another amount, without a reference, not read whole', { ...ours, ExternalIdentifier: null, Amount: 10, Extra: 1 }],
  ])('%s is never granted', async (_, row) => {
    const before = await waiting();
    const third = await observing(answering(envelope(listData([row]))), LATER_MS + 2).observe(before);
    const { checkout: after, writes } = decideCheckout(before, third, LATER_MS + 2);
    expect(after).toMatchObject({ state: 'closed', payments: [{ shown: 'unsure' }] });
    expect(writes.some((w) => w.type === 'effect' && w.task.kind === 'fulfil')).toBe(false);
  });

  it('is not granted after a row whose id cannot be read, until a listing shows it as ours again', async () => {
    const before = await waiting();
    const third = await observing(answering(envelope(listData([{ ...ours, ID: '1', ValidPayment: false }]))), LATER_MS + 2).observe(before);
    const doubted = decideCheckout(before, third, LATER_MS + 2).checkout;
    const empty = await observing(answering(envelope(listData([]))), LATER_MS + 3).observe(doubted);
    const { checkout: after, writes } = decideCheckout(doubted, empty, LATER_MS + 3);
    expect(after.state).toBe('closed');
    expect(writes.some((w) => w.type === 'effect' && w.task.kind === 'fulfil')).toBe(false);
  });

  it('is decided on the version committed, whichever of two overlapping reads finishes first', async () => {
    const closed = decideCheckout(checkout(), await observing(answering(envelope(listData([]))), LATER_MS).observe(checkout()), LATER_MS).checkout;
    const whole = envelope({ Payment: { ...liveBillingApproval, ID: 1, ExternalIdentifier: REFERENCE } });
    const a = await observing(answering(envelope(listData([ours, { ...ours, ID: 9, ExternalIdentifier: null }])), whole), LATER_MS + 1).observe(closed);
    const b = await observing(answering(envelope(listData([{ ...ours, ExternalIdentifier: 'sc:other', Extra: 1 }]))), LATER_MS + 2).observe(closed);
    for (const order of [[a, b], [b, a]]) {
      let now = closed;
      for (const observation of order) now = decideCheckout(now, observation, LATER_MS + 3).checkout;
      expect(now.state).toBe('closed');
    }
  });

  it('an attempt of ours that cannot be read whole does not let a later listing close the checkout unpaid', async () => {
    const first = await observing(answering(envelope(listData([{ ...ours, Extra: 1 }]))), OBSERVE_AT_MS).observe(checkout());
    expect(first).toMatchObject({ complete: false, payments: [{ shown: 'unsure', payment: { paymentId: '1', amountMinor: 100 } }] });
    const open = decideCheckout(checkout(), first, OBSERVE_AT_MS).checkout;
    for (const rows of [[], [{ ...ours, ExternalIdentifier: null, Amount: 10 }]]) {
      const later = await observing(answering(envelope(listData(rows))), LATER_MS).observe(open);
      const { checkout: after, writes } = decideCheckout(open, later, LATER_MS);
      expect(after.closedReason).not.toBe('unpaid');
      expect(writes.some((w) => w.type === 'effect' && w.task.kind === 'close')).toBe(false);
    }
  });

  it('still ours in a clean listing is granted', async () => {
    const before = await waiting();
    const whole = envelope({ Payment: { ...liveBillingApproval, ID: 1, ExternalIdentifier: REFERENCE } });
    const third = await observing(answering(envelope(listData([ours])), whole), LATER_MS + 2).observe(before);
    expect(decideCheckout(before, third, LATER_MS + 2).checkout.state).toBe('paid');
  });
});

it('judges by the total the checkout had when the read began', async () => {
  const before = checkout();
  const stranger = { ...liveBillingApprovalListed, ID: 9, ExternalIdentifier: null };
  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: async () => {
    before.order.amountMinor = 200;
    return new Response(JSON.stringify(envelope(listData([stranger]))));
  } });
  expect(await createSumitCheckoutProvider(billing, { now: () => OBSERVE_AT_MS }).observe(before)).toMatchObject({ complete: false });
});
