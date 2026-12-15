import { describe, expect, it } from 'vitest';
import {
  EFFECT_ALERT_TRIES,
  cancelCheckout,
  checkoutReference,
  claimEffect,
  completeEffect,
  decideCheckout,
  failEffect,
  openCheckout,
  parseCheckoutReference,
  paymentKey,
  recordPage,
  type Checkout,
  type CheckoutObservation,
  type Effect,
  type OpenCheckoutInput,
  type OpenedPage,
  type Order,
  type ProviderPayment,
} from '../src/core/index.js';
import { providerError, providerOk } from '../src/types/provider-result.js';

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
const ORDER: Order = {
  id: 'order1',
  kind: 'game_unlock',
  subjectId: 'project1',
  amountMinor: 4900,
  currency: 'ILS',
  latePayment: 'hold',
  details: { game: 'a', n: 1 },
};
const PAGE: OpenedPage = { url: 'https://pay.example/1', amountMinor: 4900, currency: 'ILS', expiresAtMs: T0 + HOUR };
const PAYMENT: ProviderPayment = { paymentId: '7', amountMinor: 4900, currency: 'ILS', date: null, customerId: null, paymentMethodId: null, documentId: null };

const input = (over: Partial<OpenCheckoutInput> = {}): OpenCheckoutInput => ({
  app: 'app',
  account: { provider: 'sumit', merchantAccount: 'test' },
  order: ORDER,
  validForMs: HOUR,
  latest: null,
  nowMs: T0,
  ...over,
});
function begin(over: Partial<OpenCheckoutInput> = {}) {
  const decision = openCheckout(input(over));
  if (decision.status !== 'open') throw new Error(JSON.stringify(decision));
  return decision;
}
const open = () => {
  const { checkout, attempt } = begin();
  return recordPage(checkout, attempt, providerOk(PAGE), T0 + 1).writes[0] as Checkout;
};
const see = (checkout: Checkout, readAtMs: number, over: Partial<Extract<CheckoutObservation, { status: 'read' }>> = {}) =>
  decideCheckout(checkout, { status: 'read', readAtMs, complete: true, payments: [], ...over }, readAtMs).checkout;

describe('openCheckout', () => {
  it('records the checkout and the attempt before the provider is called', () => {
    const { checkout, attempt, writes } = begin();
    expect(checkout).toMatchObject({ id: 'order1.1', reference: 'app:order1.1', state: 'opening', version: 1, page: { url: null } });
    expect(attempt).toMatchObject({ id: 'open_page:order1.1', state: 'sent', terms: { reference: 'app:order1.1', amountMinor: 4900 } });
    expect(writes).toEqual([checkout, attempt]);
  });

  it('gives the same page again while it is payable, also after a decline', () => {
    const checkout = see(open(), T0 + 2, { payments: [{ payment: PAYMENT, shown: 'declined' }] });
    expect(openCheckout(input({ latest: checkout, nowMs: T0 + 3 }))).toMatchObject({ status: 'reuse', url: PAGE.url });
  });

  it('reads an order whose keys a database reordered as the same order', () => {
    const latest = { ...open(), order: { ...ORDER, details: { n: 1, game: 'a' } } };
    expect(openCheckout(input({ latest, nowMs: T0 + 3 })).status).toBe('reuse');
    const changed = { ...ORDER, details: { game: 'b', n: 1 } };
    expect(openCheckout(input({ latest, order: changed, nowMs: T0 + 3 }))).toEqual({ status: 'refused', reason: 'order_changed' });
  });

  it('never asks again over a payment that may have been made', () => {
    const after = (over: Parameters<typeof see>[2]) => openCheckout(input({ latest: see(open(), T0 + 2, over), nowMs: T0 + 3 }));
    expect(after({ complete: false, payments: [{ payment: PAYMENT, shown: 'unsure' }] })).toEqual({ status: 'refused', reason: 'not_settled' });
    expect(after({ payments: [{ payment: PAYMENT, shown: 'succeeded' }] })).toEqual({ status: 'refused', reason: 'already_paid' });
    expect(after({ payments: [{ payment: { ...PAYMENT, amountMinor: 1 }, shown: 'succeeded' }] })).toEqual({ status: 'refused', reason: 'not_settled' });
  });

  it('does not send a buyer to pay again after a look that failed or was partial', () => {
    const latest = see(open(), T0 + 2, { complete: false });
    expect(openCheckout(input({ latest, nowMs: T0 + 3 }))).toEqual({ status: 'refused', reason: 'not_settled' });
    expect(openCheckout(input({ latest: see(latest, T0 + 4), nowMs: T0 + 5 })).status).toBe('reuse');
  });

  it('never replaces a page a buyer was given, however it looks after it expired', () => {
    const expired = see(open(), T0 + HOUR);
    expect(openCheckout(input({ latest: expired, nowMs: T0 + HOUR }))).toEqual({ status: 'refused', reason: 'not_settled' });
    const unpaid = see(expired, T0 + 2 * HOUR);
    expect(openCheckout(input({ latest: unpaid, nowMs: T0 + 2 * HOUR }))).toEqual({ status: 'refused', reason: 'order_closed' });
  });

  it('replaces a page whose answer never came, and then gives that link to nobody', () => {
    const first = begin();
    const second = begin({ latest: first.checkout, nowMs: T0 + 5 });
    expect(second.writes.slice(0, 2)).toMatchObject([
      { id: 'order1.1', version: 2, state: 'closed', closedReason: 'superseded', nextCheckAtMs: first.checkout.nextCheckAtMs },
      { id: 'order1.2', version: 1, sequence: 2 },
    ]);
    const late = recordPage(second.writes[0] as Checkout, first.attempt, providerOk(PAGE), T0 + 6);
    expect(late.url).toBeNull();
    expect(late.writes.map((r) => r.type)).toEqual(['attempt']);
  });

  it('does not reopen an order that was released', () => {
    const canceled = cancelCheckout(open(), T0 + 2);
    if (canceled.status !== 'canceled') throw new Error(canceled.status);
    expect(openCheckout(input({ latest: canceled.checkout, nowMs: T0 + 3 }))).toEqual({ status: 'refused', reason: 'order_closed' });
  });

  it.each<Partial<OpenCheckoutInput>>([
    { app: 'a:b' },
    { account: { provider: 'sumit', merchantAccount: 'a:b' } },
    { order: { ...ORDER, id: 'a.b' } },
    { order: { ...ORDER, amountMinor: 0 } },
    { order: { ...ORDER, amountMinor: 1.5 } },
    { order: { ...ORDER, currency: 'ils' } },
    { validForMs: Number.NaN },
  ])('refuses %o', (bad) => {
    expect(() => openCheckout(input(bad))).toThrow(TypeError);
  });
});

describe('recordPage', () => {
  it.each(['rejected', 'not_sent', 'invalid_request', 'unauthorized', 'not_found'] as const)('closes the order when the provider answers %s', (kind) => {
    const { checkout, attempt } = begin();
    const { url, writes } = recordPage(checkout, attempt, providerError(kind, 'no'), T0 + 1);
    expect(url).toBeNull();
    expect(writes).toMatchObject([
      { state: 'closed', closedReason: 'not_opened', nextCheckAtMs: null },
      { state: 'failed', error: { kind } },
      { id: 'close:order1.1' },
    ]);
  });

  it('neither closes the order nor gives the link while a payment is already listed', () => {
    const { checkout, attempt } = begin();
    const seen = see(checkout, T0 + 1, { complete: false, payments: [{ payment: PAYMENT, shown: 'unsure' }] });
    const refused = recordPage(seen, attempt, providerError('rejected', 'no'), T0 + 2);
    expect(refused).toMatchObject({ url: null, writes: [{ type: 'attempt', state: 'failed' }] });
    expect(refused.writes).toHaveLength(1);
    const answered = recordPage(seen, attempt, providerOk(PAGE), T0 + 2);
    expect(answered).toMatchObject({ url: null, writes: [{ state: 'open', page: { url: PAGE.url } }, { state: 'succeeded' }] });
  });

  it('keeps watching when the answer was lost', () => {
    const { checkout, attempt } = begin();
    const lost = providerError('unknown_outcome', 'timeout', { evidence: { customerId: '5' } });
    const { url, writes } = recordPage(checkout, attempt, lost, T0 + 1);
    expect(url).toBeNull();
    expect(writes).toMatchObject([{ type: 'attempt', state: 'unknown', providerIds: { customerId: '5' } }]);
  });

  it.each([{ amountMinor: 5000 }, { currency: 'USD' }])('never shows a page that asks for %o', (wrong) => {
    const { checkout, attempt } = begin();
    const { url, writes } = recordPage(checkout, attempt, providerOk({ ...PAGE, ...wrong }), T0 + 1);
    expect(url).toBeNull();
    expect(writes.map((r) => r.id)).toEqual(['order1.1', 'open_page:order1.1', 'close:order1.1', 'alert:page:order1.1']);
  });
});

describe('cancelCheckout', () => {
  it('ends an unpaid order, releases it, and keeps watching its page', () => {
    const before = open();
    const result = cancelCheckout(before, T0 + 2);
    if (result.status !== 'canceled') throw new Error(result.status);
    expect(result.checkout).toMatchObject({ closedReason: 'canceled', nextCheckAtMs: before.nextCheckAtMs });
    expect(result.writes.map((r) => r.id)).toEqual(['order1.1', 'close:order1.1']);
    expect(cancelCheckout(result.checkout, T0 + 3)).toEqual({ status: 'already_closed' });
  });

  it('refuses a paid order and one with a payment being checked', () => {
    const paid = see(open(), T0 + 2, { payments: [{ payment: PAYMENT, shown: 'succeeded' }] });
    expect(cancelCheckout(paid, T0 + 3)).toEqual({ status: 'refused', reason: 'already_paid' });
    const unsure = see(open(), T0 + 2, { complete: false, payments: [{ payment: PAYMENT, shown: 'unsure' }] });
    expect(cancelCheckout(unsure, T0 + 3)).toEqual({ status: 'refused', reason: 'not_settled' });
  });
});

describe('effects', () => {
  const effect = (): Effect => {
    const observation: CheckoutObservation = { status: 'read', readAtMs: T0 + 2, complete: true, payments: [{ payment: PAYMENT, shown: 'succeeded' }] };
    return decideCheckout(open(), observation, T0 + 2).writes.find((r): r is Effect => r.type === 'effect')!;
  };

  it('runs under a lease, again after it ends, and never once done', () => {
    const claim = claimEffect(effect(), T0 + 2, 1000)!;
    expect(claimEffect(claim.effect, T0 + 1001, 1000)).toBeNull();
    expect(claimEffect(claim.effect, T0 + 1002, 1000)).toMatchObject({ effect: { tries: 2 } });
    const done = completeEffect(claim.effect, T0 + 3);
    expect(done).toMatchObject({ version: 3, dueAtMs: null, doneAtMs: T0 + 3 });
    expect(claimEffect(done, T0 + HOUR, 1000)).toBeNull();
  });

  it('is retried for as long as it takes, at most an hour apart, and alerts once', () => {
    let current = effect();
    const alerts: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const now = current.dueAtMs!;
      const claim = claimEffect(current, now, 1000)!;
      alerts.push(...claim.writes.slice(1).map((r) => `${i} ${r.id}`));
      current = failEffect(claim.effect, 'down', now);
      expect(current.dueAtMs! - now).toBeLessThanOrEqual(HOUR);
    }
    expect(alerts).toEqual([`${EFFECT_ALERT_TRIES} alert:fulfil:sumit:test:7`]);
  });
});

describe('keys', () => {
  it('reads back only its own references', () => {
    expect(parseCheckoutReference('app', checkoutReference('app', 'order1.2'))).toBe('order1.2');
    for (const other of ['app2:order1.2', 'app:order1', 'app:order1.0', 'app:a:b.1', 'app:', '', null, 7]) {
      expect(parseCheckoutReference('app', other)).toBeNull();
    }
  });

  it('keeps equal payment ids of two accounts apart', () => {
    expect(paymentKey({ provider: 'p', merchantAccount: '1' }, '7')).not.toBe(paymentKey({ provider: 'p', merchantAccount: '2' }, '7'));
  });
});
