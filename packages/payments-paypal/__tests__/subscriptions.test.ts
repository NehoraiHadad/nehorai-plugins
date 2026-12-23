import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPayments, InMemoryPaymentsStorage } from '@nehorai/payments/core';
import { createPaypalCheckoutProvider, PaypalProvider } from '../src/index.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const page = { returnUrl: 'https://shop/return', cancelUrl: 'https://shop/cancel', locale: 'he-IL', plan: { planId: 'pro', name: 'Pro monthly' } };
const plan = { planId: 'pro', amountMinor: 2990, currency: 'ILS', item: { name: 'Pro' }, details: {} };
const ils = (value: string) => ({ currency_code: 'ILS', value });
const none = { name: 'RESOURCE_NOT_FOUND', message: 'The specified resource does not exist.' };

afterEach(() => vi.unstubAllGlobals());

/** The responses copy the shapes the sandbox returned on 2026-12-22 and 2026-12-23. */
function setup() {
  const clock = { ms: Date.parse('2026-12-22T20:25:30Z') };
  const now = () => clock.ms;
  const client = new PaypalProvider({ clientId: 'id', clientSecret: 'secret', environment: 'sandbox', webhookId: 'WH' });
  const saved = new Map<string, string>();
  const catalog = {
    get: async (key: string) => saved.get(key) ?? null,
    save: async (key: string, id: string) => {
      if (!saved.has(key)) saved.set(key, id);
      return saved.get(key)!;
    },
  };
  const paypal = createPaypalCheckoutProvider(client, { merchantAccount: 'shop', now, subscriptions: { app: 'sc', productName: 'Stories', brandName: 'Story Creator', catalog } });
  const storage = new InMemoryPaymentsStorage();
  const grants: string[] = [];
  const alerts: string[] = [];
  const runtime = createPayments({
    app: 'sc', storage, now, provider: paypal,
    handlers: { async fulfil() { throw Error('not a checkout sale'); }, async alert({ reason }) { alerts.push(reason); } },
    refunds: { async reversed() {} },
    subscriptions: {
      policy: { graceDays: 3, endUnpaidAfterDays: 14, requestTimeoutMs: 5000, maxRunMs: 60000 },
      providers: [{ kind: 'agreement', account: paypal.account, provider: paypal.agreements!, salesEnabled: true }],
    },
    subscriptionHandlers: {
      async periodPaid({ paymentKey }) {
        if (!(await runtime.canGrant(paymentKey, storage))) return 'blocked' as const;
        grants.push(paymentKey);
        return 'granted' as const;
      },
      async entitlement() {}, async providerQuiet() {},
    },
  });
  const calls: Array<{ method: string; path: string; query: URLSearchParams; key?: string; body: any }> = [];
  const remote = {
    plan: null as any,
    sub: null as any,
    rows: null as any[] | null,
    pages: 1,
    /** Runs after PayPal made the agreement and before we hear about it. */
    created: async () => {},
    next: (url: URL) => url,
    list: {} as object,
    fail: {} as Record<string, () => Response>,
  };
  vi.stubGlobal('fetch', async (address: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    const url = new URL(address);
    const path = url.pathname;
    if (path.endsWith('/token')) return remote.fail.token?.() ?? Response.json({ access_token: 'token', expires_in: 3600 });
    if (path.endsWith('/verify-webhook-signature')) return Response.json({ verification_status: 'SUCCESS' });
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, query: url.searchParams, key: init.headers['PayPal-Request-Id'], body });
    const forced = Object.entries(remote.fail).find(([part]) => `${init.method} ${path}`.includes(part));
    if (forced) return forced[1]();
    if (path === '/v1/catalogs/products') return Response.json({ id: 'PROD-1' }, { status: 201 });
    if (path === '/v1/billing/plans') {
      remote.plan = { id: 'P-1', ...body };
      return Response.json(remote.plan, { status: 201 });
    }
    if (path === '/v1/billing/plans/P-1') return Response.json(remote.plan);
    if (path === '/v1/billing/subscriptions') {
      remote.sub = { id: 'I-1', status: 'APPROVAL_PENDING', custom_id: body.custom_id, plan_id: body.plan_id, create_time: new Date(clock.ms).toISOString() };
      await remote.created();
      return Response.json({ ...remote.sub, links: [{ rel: 'approve', href: 'https://paypal/approve' }] }, { status: 201 });
    }
    if (path.endsWith('/transactions')) {
      if (!remote.rows) return Response.json(none, { status: 404 });
      const at = Number(url.searchParams.get('page') ?? 1);
      const size = Math.ceil(remote.rows.length / remote.pages);
      const next = new URL(url);
      next.searchParams.set('page', String(at + 1));
      const links = at < remote.pages ? [{ rel: 'NEXT', href: remote.next(next).href }] : [];
      return Response.json({ transactions: remote.rows.slice((at - 1) * size, at * size), total_items: remote.rows.length, total_pages: remote.pages, links, ...remote.list });
    }
    if (path.endsWith('/cancel')) {
      Object.assign(remote.sub, { status: 'CANCELLED', status_update_time: new Date(clock.ms).toISOString() });
      delete remote.sub.billing_info.next_billing_time;
      return new Response(null, { status: 204 });
    }
    return remote.sub ? Response.json({ ...remote.sub, plan: remote.plan }) : Response.json(none, { status: 404 });
  });
  const subscribe = () => runtime.subscribe({ subjectId: 'buyer', orderId: 'o', plan, validForMs: 3 * HOUR, page });
  function charge(id: string, next: string) {
    remote.rows ??= [];
    remote.rows.push({ id, status: 'COMPLETED', time: new Date(clock.ms).toISOString(), amount_with_breakdown: { gross_amount: ils('29.90'), fee_amount: ils('1.00'), net_amount: ils('28.90') } });
    Object.assign(remote.sub, {
      status: 'ACTIVE',
      status_update_time: new Date(clock.ms).toISOString(),
      billing_info: { next_billing_time: next, cycle_executions: [{ tenure_type: 'REGULAR', sequence: 1, cycles_completed: remote.rows.length }] },
    });
  }
  let events = 0;
  const hook = (event_type: string, resource: object) =>
    paypal.handleWebhook(runtime, {
      authAlgo: 'a', certUrl: 'u', transmissionId: 'i', transmissionSig: 's', transmissionTime: 't',
      rawBody: JSON.stringify({ id: `WH-${++events}`, event_type, resource, create_time: new Date(clock.ms).toISOString() }),
    });
  const sale = (id: string) => ({ id, state: 'completed', amount: { total: '29.90', currency: 'ILS' }, billing_agreement_id: 'I-1', custom: 'sc:o.1' });
  const sweep = () => runtime.runDue({ deadlineMs: clock.ms + HOUR, limit: 50 });
  const sub = async () => (await storage.get('subscriber', 'buyer'))!.subscriptions[0];
  return { clock, client, paypal, runtime, storage, grants, alerts, calls, remote, saved, subscribe, charge, hook, sale, sweep, sub };
}

const NEXT = '2027-01-22T10:00:00Z';

describe('the approval page', () => {
  it('makes one product and one plan, checks the plan, and binds the agreement to our reference', async () => {
    const f = setup();
    expect(await f.subscribe()).toEqual({ status: 'redirect', url: 'https://paypal/approve' });
    expect(f.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/catalogs/products', 'POST /v1/billing/plans', 'GET /v1/billing/plans/P-1', 'POST /v1/billing/subscriptions',
    ]);
    expect(f.calls[1].body).toMatchObject({
      product_id: 'PROD-1',
      billing_cycles: [{ frequency: { interval_unit: 'MONTH', interval_count: 1 }, total_cycles: 0, pricing_scheme: { fixed_price: ils('29.90') } }],
      payment_preferences: { auto_bill_outstanding: false, payment_failure_threshold: 1 },
    });
    expect(f.calls[3].body).toMatchObject({ plan_id: 'P-1', custom_id: 'sc:o.1', application_context: { user_action: 'SUBSCRIBE_NOW', shipping_preference: 'NO_SHIPPING', locale: 'he-IL' } });
    expect(f.calls.filter((c) => c.method === 'POST').every((c) => /^[0-9a-f]{64}$/.test(c.key!))).toBe(true);
    expect([...f.saved.keys()]).toEqual(['sandbox:shop:sc:product', 'sandbox:shop:sc:pro:2990:ILS']);
    expect((await f.sub()).agreement!.id).toBe('I-1');
  });

  it('never sends a buyer to a plan that was changed at PayPal', async () => {
    for (const change of [
      (p: any) => (p.billing_cycles[0].pricing_scheme.fixed_price.value = '39.90'),
      (p: any) => (p.payment_preferences.auto_bill_outstanding = true),
      (p: any) => (p.payment_preferences.setup_fee = ils('5.00')),
      (p: any) => (p.billing_cycles[0].frequency.interval_unit = 'DAY'),
      (p: any) => (p.billing_cycles[0].total_cycles = 12),
      (p: any) => (p.status = 'INACTIVE'),
      (p: any) => (p.id = 'P-2'),
      (p: any) => (p.product_id = 'PROD-2'),
      (p: any) => (p.taxes = { percentage: '18', inclusive: false }),
      (p: any) => (p.payment_preferences.payment_failure_threshold = 0),
    ]) {
      const f = setup();
      await f.subscribe();
      change(f.remote.plan);
      f.calls.length = 0;
      expect((await f.runtime.subscribe({ subjectId: 'other', orderId: 'x', plan, validForMs: HOUR, page })).status).not.toBe('redirect');
      expect(f.calls.map((c) => c.path)).toEqual(['/v1/billing/plans/P-1']);
    }
  });

  it.each([{ percentage: '18', inclusive: true }, { percentage: '0.0', inclusive: false }])('sells a plan whose tax adds nothing to the price: %j', async (taxes) => {
    const f = setup();
    await f.subscribe();
    f.remote.plan.taxes = taxes;
    expect((await f.runtime.subscribe({ subjectId: 'other', orderId: 'x', plan, validForMs: HOUR, page })).status).toBe('redirect');
  });

  it.each([
    ['a refusal', () => Response.json({ name: 'UNPROCESSABLE_ENTITY', message: 'buyer@example.com is blocked', details: [{ issue: 'USER_BLOCKED', description: 'buyer@example.com' }] }, { status: 422 }), 'PayPal POST /v1/billing/subscriptions failed (HTTP 422, UNPROCESSABLE_ENTITY, USER_BLOCKED)'],
    ['prose in place of codes', () => Response.json({ name: 'buyer@example.com', details: [{ issue: 'ask buyer@example.com' }] }, { status: 422 }), 'PayPal POST /v1/billing/subscriptions failed (HTTP 422)'],
    ['a body that is not JSON', () => new Response('buyer@example.com', { status: 502 }), 'PayPal POST /v1/billing/subscriptions answer is not JSON (HTTP 502)'],
  ])('stores no text of PayPal after %s', async (_, answer, message) => {
    const f = setup();
    f.remote.fail['POST /v1/billing/subscriptions'] = answer;
    await f.subscribe();
    const attempt = await f.storage.get('attempt', 'open_page:o.1');
    expect(attempt!.error!.message).toBe(message);
    expect(JSON.stringify(attempt)).not.toContain('buyer@example.com');
  });

  it.each([
    ['a refused create', 'POST /v1/billing/subscriptions', () => Response.json({ name: 'UNPROCESSABLE_ENTITY' }, { status: 422 }), 'failed'],
    ['a server error', 'POST /v1/billing/subscriptions', () => Response.json({}, { status: 500 }), 'unknown'],
    ['a lost answer', 'POST /v1/billing/subscriptions', () => { throw Error('reset'); }, 'unknown'],
    ['a plan that could not be read', 'GET /v1/billing/plans', () => { throw Error('reset'); }, 'failed'],
    ['no token', 'token', () => new Response('', { status: 500 }), 'failed'],
  ])('records %s as what it proves', async (_, part, answer, state) => {
    const f = setup();
    f.remote.fail[part] = answer as () => Response;
    expect((await f.subscribe()).status).not.toBe('redirect');
    expect(await f.storage.get('attempt', 'open_page:o.1')).toMatchObject({ state });
    expect((await f.sub()).status).toBe(state === 'failed' ? 'ended' : 'awaiting_first_payment');
  });
});

describe('reading an agreement', () => {
  it('reads one nobody approved, whose sale list does not exist', async () => {
    const f = setup();
    await f.subscribe();
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: true, value: { status: 'approval_pending', statusAtMs: null, sales: [], cyclesCompleted: null, interval: { unit: 'month', count: 1 } } });
  });

  it('reads the whole history, over several pages', async () => {
    const f = setup();
    await f.subscribe();
    for (const id of ['A', 'B', 'C']) f.charge(id, NEXT);
    f.remote.pages = 3;
    f.remote.rows![1].status = 'PARTIALLY_REFUNDED';
    const read = await f.paypal.agreements!.readAgreement('I-1');
    expect(read).toMatchObject({ ok: true, value: { status: 'active', cyclesCompleted: 3, nextBillingAtMs: Date.parse(NEXT), sales: [{ id: 'A', amountMinor: 2990 }, { id: 'B', status: 'partially_refunded' }, { id: 'C' }] } });
    const list = f.calls.find((c) => c.path.endsWith('/transactions'))!;
    expect(Date.parse(list.query.get('start_time')!)).toBe(Date.parse(f.remote.sub.create_time) - DAY);
  });

  it.each([
    ['COMPLETED', 'completed'], ['PARTIALLY_REFUNDED', 'partially_refunded'], ['REFUNDED', 'refunded'],
    ['PENDING', 'pending'], ['DECLINED', 'declined'], ['FAILED', 'declined'],
  ])('reads a %s sale as %s', async (theirs, status) => {
    const f = setup();
    await f.subscribe();
    f.charge('A', NEXT);
    f.remote.rows![0].status = theirs;
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: true, value: { sales: [{ id: 'A', status }] } });
  });

  it.each([
    ['the list fails', (r: any) => (r.fail['/transactions'] = () => Response.json({}, { status: 500 }))],
    ['an active agreement has no list', (r: any) => (r.rows = null)],
    ['a row has an unknown status', (r: any) => (r.rows[0].status = 'NEW')],
    ['the list is shorter than its count', (r: any) => (r.list = { transactions: [], total_items: 1, total_pages: 1 })],
    ['a counted list is left out', (r: any) => (r.list = { transactions: undefined })],
    ['one sale fills the place of two', (r: any) => (r.list = { transactions: [r.rows[0], r.rows[0]], total_items: 2 })],
    ['the count is not a number', (r: any) => (r.list = { total_items: 'many' })],
    ['a row has no amount', (r: any) => delete r.rows[0].amount_with_breakdown],
    ['the body is not JSON', (r: any) => (r.fail['GET /v1/billing/subscriptions/I-1'] = () => new Response('<html>', { status: 404 }))],
  ])('says it could not read when %s', async (_, damage) => {
    const f = setup();
    await f.subscribe();
    f.charge('A', NEXT);
    damage(f.remote);
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });

  it.each([{ transactions: [], total_items: 0, total_pages: 0 }, { total_items: 0 }, {}])('reads an approved agreement with no sales yet: %j', async (body) => {
    const f = setup();
    await f.subscribe();
    f.charge('A', NEXT);
    f.remote.fail['/transactions'] = () => Response.json(body);
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: true, value: { status: 'active', sales: [] } });
  });

  it.each([
    ['another agreement', (u: URL) => { u.pathname = u.pathname.replace('I-1', 'I-2'); }],
    ['another resource', (u: URL) => { u.pathname = '/v1/billing/plans/P-1'; }],
    ['a later start', (u: URL) => u.searchParams.set('start_time', '2026-12-22T00:00:00Z')],
    ['an earlier end', (u: URL) => u.searchParams.set('end_time', '2026-12-22T00:00:00Z')],
    ['no range', (u: URL) => { u.search = '?page=2'; }],
  ])('does not follow a page link to %s', async (_, change) => {
    const f = setup();
    await f.subscribe();
    for (const id of ['A', 'B']) f.charge(id, NEXT);
    f.remote.pages = 2;
    f.remote.next = (url) => (change(url), url);
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    expect(f.calls.filter((c) => c.path.endsWith('/transactions'))).toHaveLength(1);
  });

  it('follows a page link that writes the same range without fractions of a second', async () => {
    const f = setup();
    f.clock.ms += 123;
    await f.subscribe();
    for (const id of ['A', 'B']) f.charge(id, NEXT);
    f.remote.pages = 2;
    f.remote.next = (url) => {
      for (const key of ['start_time', 'end_time']) url.searchParams.set(key, url.searchParams.get(key)!.replace(/\.\d+Z$/, 'Z'));
      return url;
    };
    expect(await f.paypal.agreements!.readAgreement('I-1')).toMatchObject({ ok: true, value: { sales: [{ id: 'A' }, { id: 'B' }] } });
  });

  it('believes a missing agreement only before anyone approved it', async () => {
    const f = setup();
    await f.subscribe();
    f.charge('A', NEXT);
    await f.hook('PAYMENT.SALE.COMPLETED', f.sale('A'));
    f.remote.sub = null;
    f.clock.ms += DAY;
    await f.sweep();
    expect(await f.sub()).toMatchObject({ status: 'live', stop: null, agreement: { status: 'active', unreadableSinceMs: f.clock.ms } });
  });
});

describe('webhooks', () => {
  it('grants the first month from the sale event and cancels at PayPal', async () => {
    const f = setup();
    await f.subscribe();
    expect(await f.hook('BILLING.SUBSCRIPTION.CREATED', { id: 'I-1', custom_id: 'sc:o.1' })).toBe(200);
    f.clock.ms += 14 * 60_000;
    f.charge('A', NEXT);
    expect(await f.hook('PAYMENT.SALE.COMPLETED', f.sale('A'))).toBe(200);
    expect(await f.hook('BILLING.SUBSCRIPTION.ACTIVATED', { id: 'I-1', custom_id: 'sc:o.1' })).toBe(200);
    expect(f.grants).toEqual(['paypal:shop:A']);
    expect((await f.sub()).paidEndMs).toBe(Date.parse(NEXT));
    await f.runtime.requestCancel('buyer', 1, 'user', 'enough');
    await f.sweep();
    expect(f.remote.sub.status).toBe('CANCELLED');
    expect(await f.sub()).toMatchObject({ status: 'live', entitledUntilMs: Date.parse(NEXT), agreement: { status: 'cancelled' } });
    expect(f.alerts).toEqual([]);
  });

  it.each([
    ['PAYMENT.SALE.REFUNDED', { id: 'R', sale_id: 'A', amount: { total: '29.90', currency: 'ILS' } }, 'refund'],
    ['PAYMENT.SALE.REVERSED', { id: 'R', state: 'completed', amount: { total: '-29.90', currency: 'ILS' }, links: [{ rel: 'sale', href: 'https://api.paypal.com/v1/payments/sale/A' }] }, 'reversal'],
    ['CUSTOMER.DISPUTE.CREATED', { dispute_id: 'D', dispute_amount: ils('29.90'), disputed_transactions: [{ seller_transaction_id: 'A' }] }, 'dispute'],
  ])('ties %s to the sale it returns', async (type, resource, kind) => {
    const f = setup();
    await f.subscribe();
    f.charge('A', NEXT);
    await f.hook('PAYMENT.SALE.COMPLETED', f.sale('A'));
    expect(await f.hook(type, resource)).toBe(200);
    expect(await f.runtime.listUnhandled()).toMatchObject([{ kind, captureId: 'A', amountMinor: 2990, currency: 'ILS' }]);
  });

  const created = { id: 'I-1', custom_id: 'sc:o.1' };

  it('stores the agreement named by a created event that comes before our own answer', async () => {
    const f = setup();
    const seen: unknown[] = [];
    f.remote.created = async () => {
      seen.push(await f.hook('BILLING.SUBSCRIPTION.CREATED', created), (await f.sub()).agreement!.id);
    };
    expect(await f.subscribe()).toMatchObject({ status: 'redirect' });
    expect(seen).toEqual([200, 'I-1']);
    expect(await f.sub()).toMatchObject({ status: 'awaiting_first_payment', agreement: { id: 'I-1' } });
    expect(f.alerts).toEqual([]);
    expect(await f.runtime.listUnhandled()).toEqual([]);
  });

  it('asks PayPal to send a created event again when it could not be stored', async () => {
    const f = setup();
    const seen: number[] = [];
    const commit = f.storage.commit.bind(f.storage);
    f.remote.created = async () => {
      f.storage.commit = async () => { throw Error('down'); };
      seen.push(await f.hook('BILLING.SUBSCRIPTION.CREATED', created), await f.hook('BILLING.SUBSCRIPTION.CREATED', { ...created, id: 'I-9' }));
      f.storage.commit = commit;
    };
    await f.subscribe();
    expect(seen).toEqual([503, 503]);
  });

  it('keeps a created event of an agreement we did not make, for the owner', async () => {
    const f = setup();
    await f.subscribe();
    expect(await f.hook('BILLING.SUBSCRIPTION.CREATED', { ...created, id: 'I-9' })).toBe(200);
    expect(await f.runtime.listUnhandled()).toMatchObject([{ kind: 'other', eventType: 'BILLING.SUBSCRIPTION.CREATED' }]);
  });

  it('keeps an event about an agreement we do not know, for the owner', async () => {
    const f = setup();
    expect(await f.hook('PAYMENT.SALE.COMPLETED', { ...f.sale('Z'), billing_agreement_id: 'I-9' })).toBe(200);
    expect(await f.storage.get('providerEvent', 'paypal:shop:WH-1')).toMatchObject({ kind: 'other', eventType: 'PAYMENT.SALE.COMPLETED' });
  });
});
