import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_ERROR_RETRYABLE } from '@nehorai/payments';
import {
  DEFAULT_CHECKOUT_POLICY,
  decideCheckout,
  openCheckout,
  recordPage,
  type Checkout,
  type CheckoutObservation,
  type ProviderAttempt,
  type Shown,
} from '@nehorai/payments/core';
import { TRANSPORT_FAULTS, faultFetch, reply } from '@nehorai/payments-conformance';
import {
  SUMIT_BILLING_ENDPOINTS,
  SumitBilling,
  checkoutOutcome,
  createSumitCheckoutProvider,
  type CheckoutPayments,
  type SumitBillingPayment,
  type SumitPage,
} from '../src/index.js';
import { listingToObservation } from '../src/billing/core-provider.js';
import {
  AMOUNT,
  CUSTOMER_ID,
  REFERENCE,
  businessError,
  envelope,
  listData,
  listedForm,
  pagePayment,
  standingOrderPayment,
  technicalError,
  validPagePayment,
} from './fixtures/sumit-billing.js';
import {
  DECLINED_PAGE_REFERENCE,
  EXPIRED_PAGE_REFERENCE,
  liveBeginRedirect,
  liveBillingApproval,
  liveBillingApprovalListed,
  liveBillingDecline,
  livePaidPaymentsList,
  livePaymentsList,
  liveRecurringPaymentListed,
} from './fixtures/sumit-live.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const ACCOUNT = { provider: 'sumit', merchantAccount: 'test-org' };
const OPENED_AT_MS = Date.parse('2026-12-14T21:20:01Z');
const OBSERVE_AT_MS = Date.parse('2026-12-15T06:58:48Z');

function makeCheckout(over: {
  reference?: string;
  amountMinor?: number;
  currency?: string;
  openedAtMs?: number;
  validForMs?: number;
} = {}): { checkout: Checkout; attempt: ProviderAttempt } {
  const openedAtMs = over.openedAtMs ?? OPENED_AT_MS;
  const validForMs = over.validForMs ?? HOUR_MS;
  const opened = openCheckout({
    app: 'sc',
    account: ACCOUNT,
    order: {
      id: 'ord-1',
      kind: 'credit_pack',
      subjectId: 'user-1',
      amountMinor: over.amountMinor ?? 100,
      currency: over.currency ?? 'ILS',
      latePayment: 'grant',
      details: { credits: 100 },
    },
    validForMs,
    latest: null,
    nowMs: openedAtMs,
  });
  if (opened.status !== 'open') throw new Error(`expected open, got ${opened.status}`);
  const checkout: Checkout = over.reference !== undefined ? { ...opened.checkout, reference: over.reference } : opened.checkout;
  return { checkout, attempt: opened.attempt };
}

function makePage(over: Partial<SumitPage> = {}): SumitPage {
  return {
    customer: { externalIdentifier: 'user-1', name: 'Dana', email: 'd@example.test' },
    items: [{ name: '100 Credits', unitAmountMinor: 100 }],
    redirectUrl: 'https://app.test/billing/return',
    cancelUrl: 'https://app.test/billing/cancel',
    ...over,
  };
}

/** Fake fetch recording every request body and URL, answering from a queue. */
function recorder(...answers: Array<unknown | { status: number; body: string } | { throws: () => unknown }>) {
  const sent: Array<{ url: string; body: string }> = [];
  let n = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: await new Response(init.body).text() });
    const a = answers[n++];
    if (a === undefined) throw new Error(`unexpected request #${n} to ${url}`);
    if (a && typeof a === 'object' && 'throws' in a) throw (a as { throws: () => unknown }).throws();
    if (a && typeof a === 'object' && 'status' in a && 'body' in a) {
      return new Response((a as { body: string }).body, { status: (a as { status: number }).status });
    }
    return new Response(typeof a === 'string' ? a : JSON.stringify(a));
  }) as unknown as typeof globalThis.fetch;
  const billing = new SumitBilling({ companyId: 7, apiKey: 'secret-key', fetch });
  return { fetch, sent, billing };
}

describe('createSumitCheckoutProvider.openPage', () => {
  it('opens one hosted page with the checkout reference and integrates with recordPage', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: OPENED_AT_MS });
    try {
      const { checkout, attempt } = makeCheckout({ amountMinor: 3998, validForMs: 2 * HOUR_MS });
      const r = recorder(liveBeginRedirect);
      const provider = createSumitCheckoutProvider(r.billing);
      const res = await provider.openPage(
        checkout,
        makePage({
          items: [
            { name: 'Pack A', unitAmountMinor: 1999, quantity: 1 },
            { name: 'Pack B', unitAmountMinor: 1999, quantity: 1 },
          ],
          currency: 'ILS',
          documentDescription: 'Credits purchase',
        })
      );
      expect(res).toEqual({
        ok: true,
        value: {
          url: liveBeginRedirect.Data.RedirectURL,
          amountMinor: 3998,
          currency: 'ILS',
          expiresAtMs: OPENED_AT_MS + 2 * HOUR_MS,
        },
      });
      expect(r.sent).toHaveLength(1);
      expect(r.sent[0]!.url).toBe(`https://api.sumit.co.il${SUMIT_BILLING_ENDPOINTS.BEGIN_CHECKOUT}`);
      expect(JSON.parse(r.sent[0]!.body)).toMatchObject({
        ExternalIdentifier: checkout.reference,
        ExpirationHours: 2,
        PreventSavingPaymentMethod: true,
        DocumentDescription: 'Credits purchase',
        Items: [
          { Item: { Name: 'Pack A' }, Quantity: 1, UnitPrice: 19.99, Currency: 0, Description: checkout.reference },
          { Item: { Name: 'Pack B' }, Quantity: 1, UnitPrice: 19.99, Currency: 0, Description: checkout.reference },
        ],
      });

      const recorded = recordPage(checkout, attempt, res, OPENED_AT_MS);
      expect(recorded.url).toBe(liveBeginRedirect.Data.RedirectURL);
      const openRecord = recorded.writes.find((w) => w.type === 'checkout');
      expect(openRecord).toMatchObject({
        state: 'open',
        page: { url: liveBeginRedirect.Data.RedirectURL, expiresAtMs: OPENED_AT_MS + 2 * HOUR_MS },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes saveCard: true through to SUMIT when requested', async () => {
    const { checkout } = makeCheckout();
    const r = recorder(liveBeginRedirect);
    const res = await createSumitCheckoutProvider(r.billing).openPage(checkout, makePage({ saveCard: true }));
    expect(res.ok).toBe(true);
    expect(JSON.parse(r.sent[0]!.body).PreventSavingPaymentMethod).toBe(false);
  });

  it('rejects mismatched line totals or currencies with invalid_request without calling SUMIT', async () => {
    const cases: Array<{ name: string; checkout: Checkout; page: SumitPage }> = [
      {
        name: 'lines sum below order amount',
        checkout: makeCheckout({ amountMinor: 3500 }).checkout,
        page: makePage({ items: [{ name: 'Credits', unitAmountMinor: 3400 }] }),
      },
      {
        name: 'lines sum above order amount',
        checkout: makeCheckout({ amountMinor: 3500 }).checkout,
        page: makePage({ items: [{ name: 'Credits', unitAmountMinor: 1800, quantity: 2 }] }),
      },
      {
        name: 'empty items',
        checkout: makeCheckout({ amountMinor: 100 }).checkout,
        page: makePage({ items: [] }),
      },
      {
        name: 'page currency differs from order currency',
        checkout: makeCheckout({ amountMinor: 100, currency: 'ILS' }).checkout,
        page: makePage({ currency: 'USD' }),
      },
      {
        name: 'order currency unsupported by SUMIT',
        checkout: makeCheckout({ amountMinor: 100, currency: 'GBP' }).checkout,
        page: makePage(),
      },
      {
        name: 'items behind a Proxy',
        checkout: makeCheckout({ amountMinor: 100 }).checkout,
        page: makePage({ items: new Proxy([{ name: 'x', unitAmountMinor: 100 }], {}) }),
      },
      {
        name: 'non-positive page validity',
        checkout: { ...makeCheckout().checkout, page: { url: null, openedAtMs: OPENED_AT_MS, expiresAtMs: OPENED_AT_MS } },
        page: makePage(),
      },
    ];
    for (const c of cases) {
      const r = recorder();
      const res = await createSumitCheckoutProvider(r.billing).openPage(c.checkout, c.page);
      expect(res, c.name).toMatchObject({ ok: false, error: { kind: 'invalid_request', retryable: false } });
      expect(r.sent, c.name).toHaveLength(0);
    }
  });

  it('maps checkout validity to whole hours 1..240 and never reports an expiry earlier than the real one', async () => {
    const cases: Array<{ validForMs: number; wantHours: number }> = [
      { validForMs: 1, wantHours: 1 },
      { validForMs: 15 * 60_000, wantHours: 1 },
      { validForMs: HOUR_MS, wantHours: 1 },
      { validForMs: HOUR_MS + 1, wantHours: 2 },
      { validForMs: 90 * 60_000, wantHours: 2 },
      { validForMs: 240 * HOUR_MS, wantHours: 240 },
      { validForMs: 300 * HOUR_MS, wantHours: 240 },
    ];
    for (const { validForMs, wantHours } of cases) {
      vi.useFakeTimers({ toFake: ['Date'], now: OPENED_AT_MS });
      try {
        const { checkout } = makeCheckout({ validForMs });
        const r = recorder(liveBeginRedirect);
        // Simulate SUMIT taking 5 seconds to answer after opening at OPENED_AT_MS.
        const slowFetch = (async (url: string, init: RequestInit) => {
          vi.advanceTimersByTime(5_000);
          return r.fetch(url, init);
        }) as unknown as typeof fetch;
        const billing = new SumitBilling({ companyId: 7, apiKey: 'k', fetch: slowFetch });
        const res = await createSumitCheckoutProvider(billing).openPage(checkout, makePage());
        expect(res.ok, `${validForMs}ms`).toBe(true);
        if (!res.ok) continue;
        expect(JSON.parse(r.sent[0]!.body).ExpirationHours, `${validForMs}ms`).toBe(wantHours);
        // Real expiry is at most answeredAt + wantHours * 1h; never report earlier than that.
        const answeredAt = OPENED_AT_MS + 5_000;
        expect(res.value.expiresAtMs, `${validForMs}ms`).toBe(answeredAt + wantHours * HOUR_MS);
        expect(res.value.expiresAtMs).toBeGreaterThanOrEqual(OPENED_AT_MS + wantHours * HOUR_MS);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('passes provider errors through unchanged and maps unavailable to unknown_outcome without throwing', async () => {
    const { checkout } = makeCheckout();

    // BusinessError → rejected, unchanged
    const rejected = await createSumitCheckoutProvider(recorder(businessError('bad org')).billing).openPage(checkout, makePage());
    expect(rejected).toMatchObject({ ok: false, error: { kind: 'rejected', retryable: false, providerCode: '1', httpStatus: 200 } });

    // HTTP 401 / 403 → unauthorized, unchanged
    const unauth = await createSumitCheckoutProvider(recorder({ status: 401, body: 'Unauthorized' }).billing).openPage(checkout, makePage());
    expect(unauth).toMatchObject({ ok: false, error: { kind: 'unauthorized', retryable: false, httpStatus: 401 } });

    // invalid_request from SumitBilling (e.g. non-https redirectUrl) → passed through unchanged
    const badUrl = await createSumitCheckoutProvider(recorder().billing).openPage(checkout, makePage({ redirectUrl: 'http://evil.test/r' }));
    expect(badUrl).toMatchObject({ ok: false, error: { kind: 'invalid_request', retryable: false } });

    // TechnicalError → unavailable in SumitBilling → unknown_outcome on CheckoutProvider
    const tech = await createSumitCheckoutProvider(recorder(technicalError()).billing).openPage(checkout, makePage());
    expect(tech).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', retryable: false, providerCode: '2', httpStatus: 200 } });

    // Even if a custom billing client throws unexpectedly, openPage never throws.
    const throwingBilling = { beginCheckout: async () => { throw new Error('boom'); } } as unknown as SumitBilling;
    const thrown = await createSumitCheckoutProvider(throwingBilling).openPage(checkout, makePage());
    expect(thrown).toMatchObject({ ok: false, error: { kind: 'unknown_outcome', retryable: false } });
  });

  it.each(TRANSPORT_FAULTS)('transport fault ($name): never throws, never returns unavailable, 1 request', async (fault) => {
    const { checkout } = makeCheckout();
    const { fetch, calls } = faultFetch([fault.reply]);
    const billing = new SumitBilling({ companyId: 7, apiKey: 'k', fetch });
    const res = await createSumitCheckoutProvider(billing).openPage(checkout, makePage());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const expectedKind = fault.read === 'unavailable' ? 'unknown_outcome' : fault.read;
    expect(res.error.kind).toBe(expectedKind);
    expect(res.error.retryable).toBe(PROVIDER_ERROR_RETRYABLE[expectedKind]);
    expect(calls()).toBe(1);
  });
});

describe('createSumitCheckoutProvider.observe, on recorded live fixtures', () => {
  it('lists over [openedAt - 1 day, now + 1 day] and stamps readAtMs when reading began', async () => {
    const { checkout } = makeCheckout({ reference: EXPIRED_PAGE_REFERENCE, openedAtMs: OPENED_AT_MS });
    let clockMs = OBSERVE_AT_MS;
    const r = recorder(livePaymentsList);
    const slowFetch = (async (url: string, init: RequestInit) => {
      clockMs += 15_000;
      return r.fetch(url, init);
    }) as unknown as typeof fetch;
    const billing = new SumitBilling({ companyId: 7, apiKey: 'k', fetch: slowFetch });
    const obs = await createSumitCheckoutProvider(billing, { now: () => clockMs }).observe(checkout);

    expect(r.sent).toHaveLength(1);
    expect(JSON.parse(r.sent[0]!.body)).toMatchObject({
      Date_From: new Date(OPENED_AT_MS - DAY_MS).toISOString(),
      Date_To: new Date(OBSERVE_AT_MS + DAY_MS).toISOString(),
      StartIndex: 0,
    });
    expect(obs).toEqual({
      status: 'read',
      readAtMs: OBSERVE_AT_MS,
      complete: true,
      payments: [],
    });
  });

  it('maps the recorded declined page attempt to shown: declined with fields from the payment', async () => {
    const { checkout } = makeCheckout({ reference: DECLINED_PAGE_REFERENCE, openedAtMs: OPENED_AT_MS });
    const r = recorder(livePaymentsList);
    const obs = await createSumitCheckoutProvider(r.billing, { now: () => OBSERVE_AT_MS }).observe(checkout);

    expect(obs).toEqual({
      status: 'read',
      readAtMs: OBSERVE_AT_MS,
      complete: true,
      payments: [
        {
          payment: {
            paymentId: '2756977053',
            amountMinor: 100,
            currency: 'ILS',
            date: '2026-12-14T23:28:24+02:00',
            customerId: '2756972686',
            paymentMethodId: '2756977052',
            documentId: null,
          },
          shown: 'declined',
        },
      ],
    });
  });

  it('maps the recorded paid page after payments/get to shown: succeeded and fulfils via decideCheckout', async () => {
    const { checkout } = makeCheckout({ reference: DECLINED_PAGE_REFERENCE, openedAtMs: OPENED_AT_MS });
    const r = recorder(livePaidPaymentsList, envelope({ Payment: liveBillingApproval }));
    const obs = await createSumitCheckoutProvider(r.billing, { now: () => OBSERVE_AT_MS }).observe(checkout);

    expect(r.sent.map((s) => s.url.replace('https://api.sumit.co.il', ''))).toEqual([
      SUMIT_BILLING_ENDPOINTS.LIST_PAYMENTS,
      SUMIT_BILLING_ENDPOINTS.GET_PAYMENT,
    ]);
    expect(obs).toEqual({
      status: 'read',
      readAtMs: OBSERVE_AT_MS,
      complete: true,
      payments: [
        {
          payment: {
            paymentId: '2756977053',
            amountMinor: 100,
            currency: 'ILS',
            date: '2026-12-14T23:28:24+02:00',
            customerId: '2756972686',
            paymentMethodId: '2756977052',
            documentId: null,
          },
          shown: 'declined',
        },
        {
          payment: {
            paymentId: '2757603165',
            amountMinor: 100,
            currency: 'ILS',
            date: '2026-12-15T08:56:59+02:00',
            customerId: '2756972686',
            paymentMethodId: '2757603145',
            documentId: '2757603222',
          },
          shown: 'succeeded',
        },
      ],
    });

    const decision = decideCheckout(checkout, obs, OBSERVE_AT_MS);
    expect(decision.checkout.state).toBe('paid');
    expect(decision.checkout.winningPaymentId).toBe('2757603165');
    const fulfil = decision.writes.find((w) => w.type === 'effect' && w.task.kind === 'fulfil');
    expect(fulfil).toMatchObject({
      type: 'effect',
      task: {
        kind: 'fulfil',
        payment: {
          paymentId: '2757603165',
          customerId: '2756972686',
          paymentMethodId: '2757603145',
          documentId: '2757603222',
          date: '2026-12-15T08:56:59+02:00',
        },
      },
    });
  });

  it('marks a listed approval unsure when payments/get fails, omits AuthNumber, or disagrees', async () => {
    const { checkout } = makeCheckout({ reference: DECLINED_PAGE_REFERENCE, openedAtMs: OPENED_AT_MS });
    const seconds = [
      { status: 500, body: 'down' },
      envelope({ Payment: { ...liveBillingApproval, AuthNumber: null } }),
      envelope({ Payment: { ...liveBillingApproval, Amount: 2 } }),
      envelope({ Payment: { ...liveBillingApproval, ValidPayment: false } }),
      envelope({ Payment: { ...liveBillingApproval, ExternalIdentifier: 'sc:other' } }),
    ];
    for (const second of seconds) {
      const r = recorder(livePaidPaymentsList, second);
      const obs = await createSumitCheckoutProvider(r.billing, { now: () => OBSERVE_AT_MS }).observe(checkout);
      expect(obs.status, JSON.stringify(second)).toBe('read');
      if (obs.status !== 'read') continue;
      expect(obs.complete, JSON.stringify(second)).toBe(false);
      const approval = obs.payments.find((p) => p.payment.paymentId === '2757603165');
      expect(approval?.shown, JSON.stringify(second)).toBe('unsure');
    }
  });

  it('keeps complete: true when a clean standing-order payment is listed in the window', async () => {
    const { checkout } = makeCheckout({ reference: DECLINED_PAGE_REFERENCE, openedAtMs: OPENED_AT_MS });
    const r = recorder(
      envelope(listData([liveBillingApprovalListed, liveRecurringPaymentListed])),
      envelope({ Payment: liveBillingApproval })
    );
    const obs = await createSumitCheckoutProvider(r.billing, { now: () => OBSERVE_AT_MS }).observe(checkout);
    expect(obs).toMatchObject({
      status: 'read',
      complete: true,
      payments: [{ payment: { paymentId: '2757603165' }, shown: 'succeeded' }],
    });
  });

  it('returns unreadable with readAtMs on SUMIT error envelopes or thrown errors and never throws', async () => {
    const { checkout } = makeCheckout({ reference: REFERENCE, openedAtMs: OPENED_AT_MS });
    const failures = [
      { name: 'BusinessError', reply: reply(businessError()) },
      { name: 'TechnicalError', reply: reply(technicalError()) },
    ];
    for (const { name, reply: ans } of failures) {
      const { fetch } = faultFetch([ans]);
      const billing = new SumitBilling({ companyId: 7, apiKey: 'k', fetch });
      const obs = await createSumitCheckoutProvider(billing, { now: () => OBSERVE_AT_MS }).observe(checkout);
      expect(obs, name).toEqual({ status: 'unreadable', readAtMs: OBSERVE_AT_MS });
    }

    const throwingBilling = { findPaymentsByReference: async () => { throw new Error('boom'); } } as unknown as SumitBilling;
    expect(await createSumitCheckoutProvider(throwingBilling, { now: () => OBSERVE_AT_MS }).observe(checkout)).toEqual({
      status: 'unreadable',
      readAtMs: OBSERVE_AT_MS,
    });
  });

  it.each(TRANSPORT_FAULTS)('transport fault ($name): returns unreadable with readAtMs and never throws', async (fault) => {
    const { checkout } = makeCheckout({ reference: REFERENCE, openedAtMs: OPENED_AT_MS });
    const { fetch } = faultFetch([fault.reply]);
    const billing = new SumitBilling({ companyId: 7, apiKey: 'k', fetch });
    const obs = await createSumitCheckoutProvider(billing, { now: () => OBSERVE_AT_MS }).observe(checkout);
    expect(obs).toEqual({ status: 'unreadable', readAtMs: OBSERVE_AT_MS });
  });
});

// ============================================================================
// Table-driven pinning test: checkoutOutcome vs listingToObservation + core
// ============================================================================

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
    unreadable: 0,
    unreadableIds: [],
    attempts: [],
    unattributed: [],
    ...over,
  };
}

interface PinCase {
  name: string;
  listing: CheckoutPayments;
  outcome: ReturnType<typeof checkoutOutcome>['status'];
  observation: { status: 'unreadable' } | { status: 'read'; complete: boolean; shown: Array<[string, Shown]> };
}

const PIN_CASES: PinCase[] = [
  {
    name: 'empty complete listing',
    listing: baseListing(),
    outcome: 'not_paid',
    observation: { status: 'read', complete: true, shown: [] },
  },
  {
    name: 'only a clean declined attempt',
    listing: baseListing({ attempts: [declinedFact('2')] }),
    outcome: 'not_paid',
    observation: { status: 'read', complete: true, shown: [['2', 'declined']] },
  },
  {
    name: 'one clean valid attempt of exact amount',
    listing: baseListing({ attempts: [fact({ paymentId: '1' })] }),
    outcome: 'paid',
    observation: { status: 'read', complete: true, shown: [['1', 'succeeded']] },
  },
  {
    name: 'one clean valid attempt plus one clean declined attempt',
    listing: baseListing({ attempts: [declinedFact('2'), fact({ paymentId: '1' })] }),
    outcome: 'paid',
    observation: { status: 'read', complete: true, shown: [['2', 'declined'], ['1', 'succeeded']] },
  },
  {
    name: 'one clean valid attempt of wrong amount',
    listing: baseListing({ attempts: [fact({ paymentId: '1', amount: { amountMinor: 200, currency: 'ILS' } })] }),
    outcome: 'paid_wrong_amount',
    observation: { status: 'read', complete: true, shown: [['1', 'succeeded']] },
  },
  {
    name: 'one clean valid attempt of wrong currency',
    listing: baseListing({ attempts: [fact({ paymentId: '1', amount: { amountMinor: 100, currency: 'GBP' } })] }),
    outcome: 'paid_wrong_amount',
    observation: { status: 'read', complete: true, shown: [['1', 'succeeded']] },
  },
  {
    name: 'two clean valid attempts (double charge)',
    listing: baseListing({ attempts: [fact({ paymentId: '1' }), fact({ paymentId: '2' })] }),
    outcome: 'paid_more_than_once',
    observation: { status: 'read', complete: true, shown: [['1', 'succeeded'], ['2', 'succeeded']] },
  },
  {
    name: 'identical duplicate of one valid attempt in complete listing',
    listing: baseListing({ attempts: [fact({ paymentId: '1' }), fact({ paymentId: '1' })] }),
    outcome: 'paid',
    observation: { status: 'read', complete: true, shown: [['1', 'succeeded']] },
  },
  {
    name: 'incomplete listing (cut short / overlap), empty',
    listing: baseListing({ complete: false }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [] },
  },
  {
    name: 'incomplete listing shadows a valid attempt',
    listing: baseListing({ complete: false, attempts: [fact({ paymentId: '1' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'incomplete listing shadows a declined attempt',
    listing: baseListing({ complete: false, attempts: [declinedFact('2')] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'unsure']] },
  },
  {
    name: 'unreadable row without foreign id (may be ours), empty',
    listing: baseListing({ unreadable: 1, unreadableIds: [] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [] },
  },
  {
    name: 'unreadable row without foreign id shadows every attempt',
    listing: baseListing({ unreadable: 1, unreadableIds: [], attempts: [fact({ paymentId: '1' }), declinedFact('2')] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure'], ['2', 'unsure']] },
  },
  {
    name: 'unreadableIds names our attempt (payments/get failed or unreadable version)',
    listing: baseListing({ unreadable: 1, unreadableIds: ['1'], attempts: [fact({ paymentId: '1' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'unreadableIds names one of two attempts: only the named one is shadowed, complete is false',
    listing: baseListing({ unreadable: 1, unreadableIds: ['2'], attempts: [fact({ paymentId: '1' }), fact({ paymentId: '2' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'succeeded'], ['2', 'unsure']] },
  },
  {
    name: 'unreadable row of another checkout (foreign id) still keeps complete: false when empty',
    listing: baseListing({ unreadable: 1, unreadableIds: ['9'], attempts: [] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [] },
  },
  {
    name: 'unreadable row of another checkout keeps complete: false with declined attempt',
    listing: baseListing({ unreadable: 1, unreadableIds: ['9'], attempts: [declinedFact('2')] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'declined']] },
  },
  {
    name: 'unreadable row of another checkout keeps complete: false with one valid attempt',
    listing: baseListing({ unreadable: 1, unreadableIds: ['9'], attempts: [fact({ paymentId: '1' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'succeeded']] },
  },
  {
    name: 'unreadable row of another checkout with two valid attempts keeps complete: false',
    listing: baseListing({ unreadable: 1, unreadableIds: ['9'], attempts: [fact({ paymentId: '1' }), fact({ paymentId: '2' })] }),
    outcome: 'paid_more_than_once',
    observation: { status: 'read', complete: false, shown: [['1', 'succeeded'], ['2', 'succeeded']] },
  },
  {
    name: 'malformed unreadable < unreadableIds.length shadows attempts and is incomplete',
    listing: baseListing({ unreadable: 0, unreadableIds: ['9'], attempts: [fact({ paymentId: '1' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'unattributed payment without our reference, empty attempts',
    listing: baseListing({ unattributed: [fact({ paymentId: '9', reference: null })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [] },
  },
  {
    name: 'unattributed payment alongside a declined attempt',
    listing: baseListing({ attempts: [declinedFact('2')], unattributed: [fact({ paymentId: '9', reference: null })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'declined']] },
  },
  {
    name: 'unattributed payment alongside a valid attempt keeps complete: false',
    listing: baseListing({ attempts: [fact({ paymentId: '1' })], unattributed: [fact({ paymentId: '9', reference: null })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'succeeded']] },
  },
  {
    name: 'same payment id in attempts and unattributed (two references)',
    listing: baseListing({
      attempts: [fact({ paymentId: '1', reference: REFERENCE })],
      unattributed: [fact({ paymentId: '1', reference: 'sc:other' })],
    }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'two differing versions of the same payment id in attempts',
    listing: baseListing({ attempts: [declinedFact('1'), fact({ paymentId: '1' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'listed valid payment without payments/get (no authNumber)',
    listing: baseListing({ attempts: [fact({ paymentId: '1', authNumber: null, status: 'unknown' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'valid payment with tampered status=succeeded but no authNumber',
    listing: baseListing({ attempts: [fact({ paymentId: '1', authNumber: null, status: 'succeeded' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'valid payment with decline issuer status',
    listing: baseListing({ attempts: [fact({ paymentId: '1', providerStatus: '003', status: 'unknown' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'valid payment with unexpected status description',
    listing: baseListing({ attempts: [fact({ paymentId: '1', providerStatusDescription: ' (קוד 003)', status: 'unknown' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'declined payment with an authorization number',
    listing: baseListing({ attempts: [declinedFact('2', { authNumber: '123', status: 'unknown' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'unsure']] },
  },
  {
    name: 'declined payment of a non-card payment method',
    listing: baseListing({
      attempts: [declinedFact('2', { paymentMethod: { id: '5', type: 'direct_debit', lastDigits: null, expirationMonth: null, expirationYear: null }, status: 'unknown' })],
    }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'unsure']] },
  },
  {
    name: 'declined payment whose stated status lies as succeeded',
    listing: baseListing({ attempts: [declinedFact('2', { status: 'succeeded' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['2', 'unsure']] },
  },
  {
    name: 'attempt belonging to a standing order',
    listing: baseListing({ attempts: [fact({ paymentId: '1', recurringItemIds: ['77'] })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'attempt dated outside the listing window',
    listing: baseListing({ attempts: [fact({ paymentId: '1', date: '2001-01-01T00:00:00Z' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'attempt with zoneless date',
    listing: baseListing({ attempts: [fact({ paymentId: '1', date: '2026-12-15T10:00:00' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure']] },
  },
  {
    name: 'attempts naming two different customers (both declined)',
    listing: baseListing({ attempts: [declinedFact('1', { customerId: '10' }), declinedFact('2', { customerId: '20' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'declined'], ['2', 'declined']] },
  },
  {
    name: 'attempts naming two different customers (valid + declined)',
    listing: baseListing({ attempts: [fact({ paymentId: '1', customerId: '10' }), declinedFact('2', { customerId: '20' })] }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'succeeded'], ['2', 'declined']] },
  },
  {
    name: 'duplicate id versions carrying different customers alongside a valid attempt',
    listing: baseListing({
      attempts: [
        declinedFact('1', { customerId: '10' }),
        declinedFact('1', { customerId: '20' }),
        fact({ paymentId: '3', customerId: '10' }),
      ],
    }),
    outcome: 'unknown',
    observation: { status: 'read', complete: false, shown: [['1', 'unsure'], ['3', 'unsure']] },
  },
  {
    name: 'invalid listedFrom date',
    listing: baseListing({ listedFrom: new Date(Number.NaN) }),
    outcome: 'unknown',
    observation: { status: 'unreadable' },
  },
  {
    name: 'malformed payment fact in attempts',
    listing: baseListing({ attempts: [{ ...fact(), authNumber: undefined } as unknown as SumitBillingPayment] }),
    outcome: 'unknown',
    observation: { status: 'unreadable' },
  },
];

describe('pinning checkoutOutcome against listingToObservation and decideCheckout', () => {
  const pastCloseMs = OPENED_AT_MS + HOUR_MS + DEFAULT_CHECKOUT_POLICY.closeAfterMs + 1_000;

  it.each(PIN_CASES)('$name', ({ listing, outcome: wantOutcome, observation: wantObs }) => {
    const out = checkoutOutcome(listing, AMOUNT);
    expect(out.status).toBe(wantOutcome);

    const obs: CheckoutObservation = listingToObservation(listing, pastCloseMs);
    expect(obs.status).toBe(wantObs.status);
    if (wantObs.status === 'read' && obs.status === 'read') {
      expect(obs.complete).toBe(wantObs.complete);
      expect(obs.payments.map((p) => [p.payment.paymentId, p.shown])).toEqual(wantObs.shown);
    }

    // Invariant 1: whenever checkoutOutcome says unknown, observation is NEVER complete.
    if (out.status === 'unknown') {
      expect(obs.status === 'unreadable' || obs.complete === false).toBe(true);
    }

    // Invariant 2: proving absence (complete with no non-declined payments) matches not_paid exactly.
    const provesAbsent = obs.status === 'read' && obs.complete && obs.payments.every((p) => p.shown === 'declined');
    expect(provesAbsent).toBe(out.status === 'not_paid');

    // Invariant 3: decideCheckout past expiry closes as unpaid iff checkoutOutcome says not_paid.
    const { checkout } = makeCheckout({ reference: REFERENCE, openedAtMs: OPENED_AT_MS, validForMs: HOUR_MS });
    const open: Checkout = { ...checkout, state: 'open', page: { ...checkout.page, url: 'https://pay.sumit.co.il/x' } };
    const dec = decideCheckout(open, obs, pastCloseMs);
    expect(dec.checkout.closedReason === 'unpaid').toBe(out.status === 'not_paid');

    // Invariant 4: two customers never fulfil in decideCheckout either.
    if (new Set(listing.attempts.map((p) => p.customerId)).size > 1) {
      expect(dec.checkout.state).not.toBe('paid');
    }
  });

  it('pins end-to-end findPaymentsByReference listings against checkoutOutcome across live-shaped edge cases', async () => {
    const { checkout } = makeCheckout({ reference: REFERENCE, openedAtMs: OPENED_AT_MS });
    const filler = (from: number, n = 1000) => Array.from({ length: n }, (_, i) => pagePayment({ ID: from + i, ExternalIdentifier: 'sc:other' }));
    const cases: Array<{ name: string; pages: unknown[] }> = [
      { name: 'empty', pages: [envelope(listData([]))] },
      { name: 'clean decline', pages: [envelope(listData([pagePayment({ ID: 1 })]))] },
      { name: 'clean approval', pages: [envelope(listData([listedForm(validPagePayment({ ID: 1 }))])), envelope({ Payment: validPagePayment({ ID: 1 }) })] },
      { name: 'standing order only', pages: [envelope(listData([listedForm(standingOrderPayment())]))] },
      { name: 'other checkout only', pages: [envelope(listData([listedForm(validPagePayment({ ID: 1, ExternalIdentifier: 'sc:other' }))]))] },
      { name: 'unattributed valid payment', pages: [envelope(listData([listedForm(validPagePayment({ ID: 3, ExternalIdentifier: null }))]))] },
      { name: 'unreadable row of ours', pages: [envelope(listData([{ ...pagePayment({ ID: 1 }), Amount: 1.005 }]))] },
      { name: 'unreadable row of another checkout', pages: [envelope(listData([{ ...pagePayment({ ID: 9, ExternalIdentifier: 'sc:other' }), Amount: 1.005 }]))] },
      { name: 'short page promising more', pages: [envelope(listData([listedForm(validPagePayment({ ID: 1 }))], true)), envelope({ Payment: validPagePayment({ ID: 1 }) })] },
      { name: 'page over 1000 rows', pages: [envelope(listData(filler(10, 1001)))] },
      { name: 'live declined + approval with get failure', pages: [envelope(listData([pagePayment({ ID: 1 }), listedForm(validPagePayment({ ID: 2 }))])), { status: 500, body: 'down' }] },
      { name: 'live billing decline fixture', pages: [envelope(listData([liveBillingDecline]))] },
    ];
    for (const c of cases) {
      const r1 = recorder(...c.pages);
      const listed = await r1.billing.findPaymentsByReference(REFERENCE, {
        from: new Date(OPENED_AT_MS - DAY_MS),
        to: new Date(OBSERVE_AT_MS + DAY_MS),
      });
      expect(listed.ok, c.name).toBe(true);
      if (!listed.ok) continue;
      const out = checkoutOutcome(listed.value, AMOUNT);

      const r2 = recorder(...c.pages);
      const obs = await createSumitCheckoutProvider(r2.billing, { now: () => OBSERVE_AT_MS }).observe(checkout);
      expect(obs.status, c.name).toBe('read');
      if (obs.status !== 'read') continue;
      if (out.status === 'unknown') expect(obs.complete, c.name).toBe(false);
      expect(obs.complete && obs.payments.every((p) => p.shown === 'declined'), c.name).toBe(out.status === 'not_paid');
    }
  });
});
