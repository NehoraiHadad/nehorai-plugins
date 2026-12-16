import { expect, it, vi } from 'vitest';
import { createPayments, InMemoryPaymentsStorage, openCheckout } from '@nehorai/payments/core';
import { faultFetch, reply } from '@nehorai/payments-conformance';
import { createSumitCheckoutProvider, SumitBilling } from '../src/index.js';
import { AMOUNT, envelope, listedForm, listData, pagePayment, technicalError, validPagePayment } from './fixtures/sumit-billing.js';

const hour = 3_600_000;
const day = 24 * hour;
const start = Date.parse('2026-12-14T21:00:00Z');
const account = { provider: 'sumit', merchantAccount: '7' };

function checkout(id: string, nowMs = start) {
  const opened = openCheckout({
    app: 'app', account, latest: null, nowMs, validForMs: hour,
    order: { id, kind: 'credits', subjectId: id, ...AMOUNT, latePayment: 'grant', details: {} },
  });
  if (opened.status !== 'open') throw Error('opening failed');
  return { ...opened.checkout, state: 'open' as const };
}

function setup(...answers: unknown[]) {
  const send = vi.fn(faultFetch(answers.map(a => reply(a))).fetch);
  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: send });
  const clock = { ms: start + 12 * hour };
  const now = () => clock.ms;
  const provider = createSumitCheckoutProvider(billing, { now });
  const storage = new InMemoryPaymentsStorage();
  const grants: string[] = [];
  const alerts: string[] = [];
  const runtime = createPayments({
    storage, provider, app: 'app', now, keepAliveAfterMs: false,
    handlers: { async fulfil(task) { grants.push(task.checkoutId); }, async alert({ reason }) { alerts.push(reason); } },
  });
  const sweep = () => runtime.runDue({ limit: 30, deadlineMs: now() + hour });
  const request = (index: number) => new Response(send.mock.calls[index][1]!.body).json();
  return { send, storage, grants, alerts, sweep, clock, provider, request, billing };
}

const orders = Array.from({ length: 20 }, (_, i) => checkout('order' + i));
const payment = (ID: number, i: number, Amount = 1) => validPagePayment({ ID, ExternalIdentifier: orders[i].reference, Amount });

it('settles twenty due pages from one listing, confirming only their approvals', async () => {
  const whole = [payment(1, 0), payment(2, 3, 2), payment(3, 4), payment(4, 4)];
  const rows = [pagePayment({ ID: 5, ExternalIdentifier: orders[1].reference }), ...whole.map(listedForm)];
  const f = setup(envelope(listData(rows)), ...whole.map(Payment => envelope({ Payment })));
  await f.storage.commit(orders);
  expect(await f.sweep()).toMatchObject({ checkouts: 20, errors: [] });
  expect(f.send.mock.calls.filter(([url]) => String(url).endsWith('/payments/list/'))).toHaveLength(1);
  expect(f.send).toHaveBeenCalledTimes(5);
  expect(f.grants.sort()).toEqual(['order0.1', 'order4.1']);
  const saved = await Promise.all(orders.map(c => f.storage.get('checkout', c.id)));
  expect(saved[0]).toMatchObject({ winningPaymentId: '1' });
  expect(saved[1]).toMatchObject({ closedReason: 'unpaid', payments: [{ shown: 'declined' }] });
  expect(saved[3]).toMatchObject({ closedReason: 'held', payments: [{ decision: 'held' }] });
  expect(saved[4]).toMatchObject({ winningPaymentId: '3', payments: [{ decision: 'fulfilled' }, { decision: 'held' }] });
  for (const empty of [saved[2], ...saved.slice(5)]) {
    expect(empty).toMatchObject({ closedReason: 'unpaid', payments: [] });
  }
});

it.each(['failed', 'partial'])('retries all twenty after a %s listing even beyond the late watch', async kind => {
  const row = pagePayment({ ExternalIdentifier: orders[0].reference });
  const first = kind === 'failed' ? technicalError() : envelope(listData([row], true));
  const f = setup(first, envelope(listData([row])));
  f.clock.ms += 8 * day;
  await f.storage.commit(orders);
  expect(await f.sweep()).toMatchObject({ checkouts: 20, errors: [] });
  expect(f.send).toHaveBeenCalledTimes(1);
  f.clock.ms += 5 * 60_000;
  const due = await f.storage.dueCheckouts(f.clock.ms, 20);
  expect(due).toHaveLength(20);
  expect(due.every(c => c.state === 'open' && !c.lastReadComplete)).toBe(true);
  expect(await f.sweep()).toMatchObject({ checkouts: 20, errors: [] });
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('filters old evidence before attribution and overlap checks while keeping the inclusive boundary', async () => {
  const recent = checkout('new', start + day);
  const old = checkout('old');
  const row = { ExternalIdentifier: recent.reference, Date: new Date(start - 1).toISOString() };
  const earlier = [
    pagePayment({ ...row, ID: 1 }),
    validPagePayment({ ...row, ID: 2 }),
    pagePayment({ ...row, ID: 3, Extra: 1 }),
    validPagePayment({ ...row, ID: 4, ExternalIdentifier: null }),
    validPagePayment({ ...row, ID: 5, ExternalIdentifier: null, Amount: 1.005 }),
  ];
  const inside = pagePayment({ ...row, ID: 1, Date: new Date(start).toISOString() });
  const f = setup(envelope(listData([...earlier, inside])), envelope(listData([inside])));
  f.clock.ms = start + 2 * day;
  const judge = await f.provider.observe([recent, old]);
  const narrow = await judge(recent);
  const wide = await judge(old);
  expect(await f.request(0)).toMatchObject({
    Date_From: new Date(start - day).toISOString(), Date_To: new Date(f.clock.ms + day).toISOString(),
  });
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(narrow).toEqual(await (await f.provider.observe([recent]))(recent));
  expect(narrow).toMatchObject({ complete: true, payments: [{ shown: 'declined' }] });
  expect(wide).toMatchObject({ complete: false, payments: [] });
});

it('reads a full page once and continues at 1000 for the entire batch', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => pagePayment({ ID: i + 1 }));
  const last = pagePayment({ ExternalIdentifier: orders[1].reference });
  const f = setup(envelope(listData(rows, true)), envelope(listData([last])));
  const judge = await f.provider.observe(orders.slice(0, 2));
  const first = await judge(orders[0]);
  const second = await judge(orders[1]);
  expect(await f.request(0)).toMatchObject({ StartIndex: 0 });
  expect(await f.request(1)).toMatchObject({ StartIndex: 1000 });
  expect(first).toMatchObject({ complete: true, payments: [] });
  expect(second).toMatchObject({ complete: true, payments: [{ shown: 'declined' }] });
});

it('keeps a failed detail lookup local to its own approval', async () => {
  const first = payment(1, 0);
  const second = payment(2, 1);
  const f = setup(envelope(listData([first, second].map(listedForm))), technicalError(), envelope({ Payment: second }));
  const judge = await f.provider.observe(orders.slice(0, 2));
  expect(f.send).toHaveBeenCalledTimes(1);
  const readAtMs = f.clock.ms;
  f.clock.ms += hour;
  expect(await judge(orders[0])).toMatchObject({ readAtMs, complete: false, payments: [{ shown: 'unsure', payment: { paymentId: '1' } }] });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(await judge(orders[1])).toMatchObject({ readAtMs, complete: true, payments: [{ shown: 'succeeded', payment: { paymentId: '2' } }] });
});

it('does no I/O for an empty or mixed-account batch', async () => {
  const f = setup();
  await f.provider.observe([]);
  const other = { ...orders[1], account: { ...account, merchantAccount: '8' } };
  const judge = await f.provider.observe([orders[0], other]);
  expect(await judge(orders[0])).toMatchObject({ status: 'unreadable' });
  expect(await judge(other)).toMatchObject({ status: 'unreadable' });
  expect(f.send).not.toHaveBeenCalled();
});

it('re-lists just the newer windows after a contradictory date and commits them in the same sweep', async () => {
  const old = checkout('old');
  const recent = checkout('recent', start + day);
  const next = checkout('next', start + day + hour);
  const invalid = pagePayment({ Date: '2001-01-01T00:00:00Z' });
  const f = setup(envelope(listData([invalid])), envelope(listData([])), envelope(listData([])));
  f.clock.ms = start + 2 * day;
  await f.storage.commit([old, recent, next]);
  expect(await f.sweep()).toMatchObject({ checkouts: 3, errors: [] });
  expect(f.send).toHaveBeenCalledTimes(3);
  for (const [i, c] of [old, recent, next].entries()) {
    expect(await f.request(i)).toMatchObject({ Date_From: new Date(c.page.openedAtMs - day).toISOString() });
    expect((await f.storage.get('checkout', c.id))?.closedReason).toBe(i ? 'unpaid' : null);
  }
});

it('on hitting the page limit, waits for the shorter checkout before listing its own window', async () => {
  const recent = checkout('recent', start + hour);
  const rows = Array.from({ length: 1000 }, (_, i) => pagePayment({ ID: i + 1 }));
  const paid = validPagePayment({ ExternalIdentifier: recent.reference });
  const f = setup(envelope(listData(rows, true)), envelope(listData([listedForm(paid)])), envelope({ Payment: paid }));
  const provider = createSumitCheckoutProvider(f.billing, { maxPages: 1, now: () => f.clock.ms });
  const judge = await provider.observe([orders[0], recent]);
  expect(await judge(orders[0])).toMatchObject({ complete: false });
  expect(f.send).toHaveBeenCalledTimes(1);
  f.clock.ms += hour;
  expect(await judge(recent)).toMatchObject({ complete: true, readAtMs: f.clock.ms, payments: [{ shown: 'succeeded' }] });
  expect(await f.request(1)).toMatchObject({
    Date_From: new Date(start + hour - day).toISOString(), Date_To: new Date(f.clock.ms + day).toISOString(), StartIndex: 0,
  });
  expect(f.send).toHaveBeenCalledTimes(3);
});

it('does not start another shorter listing once the sweep deadline passes', async () => {
  const f = setup(envelope(listData([], true)), envelope(listData([])));
  await f.storage.commit([orders[0], checkout('later', start + hour), checkout('last', start + 2 * hour)]);
  const read = f.billing.findPaymentsByReference.bind(f.billing);
  vi.spyOn(f.billing, 'findPaymentsByReference').mockImplementation(async (...args) => {
    f.clock.ms += hour;
    return read(...args);
  });
  expect(await f.sweep()).toMatchObject({ checkouts: 2, errors: [] });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect((await f.storage.dueCheckouts(f.clock.ms, 3)).map(c => c.id)).toContain('last.1');
});

it('does not repeat an unreadable listing even for a shorter window', async () => {
  const f = setup(technicalError());
  const recent = checkout('recent', start + hour);
  const judge = await f.provider.observe([orders[0], recent]);
  expect(await judge(orders[0])).toMatchObject({ status: 'unreadable' });
  expect(await judge(recent)).toMatchObject({ status: 'unreadable' });
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('leaves an old company checkout open and alerts without consulting the new company', async () => {
  const f = setup(envelope(listData([])));
  const other = { ...orders[0], account: { ...account, merchantAccount: '8' } };
  await f.storage.commit([other]);
  f.clock.ms += 8 * day;
  expect(await f.sweep()).toMatchObject({ checkouts: 1, errors: [] });
  f.clock.ms += 3 * hour;
  expect(await f.sweep()).toMatchObject({ checkouts: 1, errors: [] });
  expect(await f.storage.get('checkout', other.id)).toMatchObject({ state: 'open', lastReadComplete: false });
  expect(f.alerts).toEqual(['listing_incomplete']);
  expect(f.send).not.toHaveBeenCalled();
});

it.each(['an empty listing', 'a failure'])('keeps an approval from the shared listing when the shorter one answers with %s', async answer => {
  const recent = checkout('recent', start + hour);
  const paid = validPagePayment({ ID: 5000, ExternalIdentifier: recent.reference });
  const rows = [...Array.from({ length: 999 }, (_, i) => pagePayment({ ID: i + 1 })), listedForm(paid)];
  const own = answer === 'a failure' ? technicalError() : envelope(listData([]));
  const f = setup(envelope(listData(rows, true)), technicalError(), envelope({ Payment: paid }), own);
  const judge = await f.provider.observe([orders[0], recent]);
  expect(await judge(recent)).toMatchObject({
    complete: false, truncated: true, payments: [{ payment: { paymentId: '5000' }, shown: 'unsure' }],
  });
});

it('hands a person two versions of one payment, or one without a date, when every page was read', async () => {
  const ours = { ExternalIdentifier: orders[0].reference };
  const twice = [validPagePayment({ ...ours, ID: 9 }), pagePayment({ ...ours, ID: 9 })];
  const undated = [validPagePayment({ ...ours, ID: 9, Date: '2001-01-01T00:00:00Z' })];
  for (const rows of [twice, undated]) {
    const whole = envelope({ Payment: rows[0] });
    const f = setup(envelope(listData(rows)), whole, whole, whole);
    f.clock.ms += 8 * day;
    await f.storage.commit([orders[0]]);
    expect(await f.sweep()).toMatchObject({ checkouts: 1, errors: [] });
    expect(await f.storage.get('checkout', orders[0].id)).toMatchObject({ closedReason: 'held', payments: [{ decision: 'held' }] });
    expect(f.grants).toEqual([]);
  }
});

it('never opens a page for another company', async () => {
  const f = setup();
  const other = { ...orders[0], account: { ...account, merchantAccount: 'test-org' } };
  const items = [{ name: 'credits', unitAmountMinor: other.order.amountMinor }];
  expect(await f.provider.openPage(other, { items } as never)).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  expect(f.send).not.toHaveBeenCalled();
});
