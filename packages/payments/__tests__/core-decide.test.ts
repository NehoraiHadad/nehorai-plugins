/**
 * decideCheckout on its own: each listing is applied to the checkout the last one left.
 * Interleavings on a real storage are the suite in @nehorai/payments-conformance.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHECKOUT_POLICY as POLICY,
  cancelCheckout,
  claimCheckout,
  decideCheckout,
  hasUndecidedPayment,
  openCheckout,
  recordPage,
  type Checkout,
  type CheckoutObservation,
  type DecideOptions,
  type Order,
  type PaymentFact,
  type PaymentsRecord,
  type ProviderPayment,
  type Shown,
} from '../src/core/index.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;
const EXPIRES = T0 + HOUR;
const CLOSES = EXPIRES + POLICY.closeAfterMs;
const WATCH_ENDS = EXPIRES + POLICY.lateWatchForMs;

const ORDER: Order = { id: 'order1', kind: 'credit_pack', subjectId: 'user1', amountMinor: 4900, currency: 'ILS', latePayment: 'grant', details: { credits: 100 } };
const ACCOUNT = { provider: 'sumit', merchantAccount: 'test' };

const pay = (paymentId: string, over: Partial<ProviderPayment> = {}): ProviderPayment => ({
  paymentId,
  amountMinor: 4900,
  currency: 'ILS',
  date: '2027-01-15T10:00:00',
  customerId: 'c1',
  paymentMethodId: null,
  documentId: null,
  ...over,
});
type Row = ProviderPayment | [ProviderPayment, Shown];
const list = (readAtMs: number, rows: Row[] = [], complete = true): CheckoutObservation => ({
  status: 'read',
  readAtMs,
  complete,
  payments: rows.map((row) => (Array.isArray(row) ? { payment: row[0], shown: row[1] } : { payment: row, shown: 'succeeded' })),
});
const partial = (readAtMs: number, rows: Row[] = []) =>
  list(readAtMs, rows.map((row): Row => (Array.isArray(row) ? row : [row, 'unsure'])), false);
const unreadable = (readAtMs: number): CheckoutObservation => ({ status: 'unreadable', readAtMs });

function opened(order: Partial<Order> = {}): Checkout {
  const decision = openCheckout({ app: 'app', account: ACCOUNT, order: { ...ORDER, ...order }, validForMs: HOUR, latest: null, nowMs: T0 });
  if (decision.status !== 'open') throw new Error(decision.status);
  const page = { url: 'https://pay.example/1', amountMinor: 4900, currency: 'ILS', expiresAtMs: EXPIRES };
  return recordPage(decision.checkout, decision.attempt, { ok: true, value: page }, T0).writes[0] as Checkout;
}

/** Apply observations in the order they finish; `now` never runs behind a reading. */
function run(checkout: Checkout, observations: CheckoutObservation[], options: DecideOptions = {}) {
  const records: PaymentsRecord[] = [];
  let now = T0;
  for (const observation of observations) {
    now = Math.max(now, observation.readAtMs);
    const decision = decideCheckout(checkout, observation, now, options);
    expect(decision.checkout.version).toBe(checkout.version + 1);
    expect(decision.writes[0]).toBe(decision.checkout);
    checkout = decision.checkout;
    records.push(...decision.writes.slice(1));
  }
  const facts = records.filter((r): r is PaymentFact => r.type === 'payment');
  return {
    checkout,
    effects: records.filter((r) => r.type === 'effect').map((r) => r.id),
    fulfilled: facts.filter((f) => f.disposition.status === 'fulfilled').map((f) => f.payment.paymentId),
    held: Object.fromEntries(facts.flatMap((f) => (f.disposition.status === 'held' ? [[f.payment.paymentId, f.disposition.hold.reason]] : []))),
  };
}

const closedUnpaid = (order: Partial<Order> = {}) => run(opened(order), [list(CLOSES)]).checkout;

describe('an open checkout', () => {
  it('is paid by the one payment of exactly the order amount', () => {
    const result = run(opened(), [list(T0 + 1, [pay('7')])]);
    expect(result.checkout).toMatchObject({ state: 'paid', winningPaymentId: '7' });
    expect(result.fulfilled).toEqual(['7']);
    expect(result.effects).toEqual(['fulfil:sumit:test:7']);
  });

  it('is paid once by two payments: the earliest fulfils, the other is held and alerted', () => {
    const result = run(opened(), [list(T0 + 1, [pay('8'), pay('9', { date: '2027-01-15T09:00:00' })])]);
    expect(result).toMatchObject({ fulfilled: ['9'], held: { 8: 'duplicate' } });
    expect(result.effects).toContain('alert:hold:sumit:test:8');
  });

  it('breaks a date tie by the id as a number, and puts a payment without a date last', () => {
    expect(run(opened(), [list(T0 + 1, [pay('10'), pay('9')])]).fulfilled).toEqual(['9']);
    expect(run(opened(), [list(T0 + 1, [pay('1', { date: null }), pay('10'), pay('9')])]).fulfilled).toEqual(['9']);
  });

  it.each([{ amountMinor: 4899 }, { currency: 'USD' }])('holds a payment of %o and fulfils nothing', (wrong) => {
    const result = run(opened(), [list(T0 + 1, [pay('7', wrong)])]);
    expect(result).toMatchObject({ fulfilled: [], held: { 7: 'wrong_amount' }, checkout: { state: 'closed', closedReason: 'held' } });
  });

  it('decides nothing on a payment only a partial listing names, and says so', () => {
    const result = run(opened(), [partial(T0 + 1, [pay('7')])]);
    expect(result).toMatchObject({ fulfilled: [], held: {}, checkout: { state: 'open' } });
    expect(hasUndecidedPayment(result.checkout)).toBe(true);
    expect(run(result.checkout, [list(T0 + 2, [pay('7')])]).fulfilled).toEqual(['7']);
  });

  it('stays payable after a decline and is paid by the next attempt', () => {
    const declined = run(opened(), [list(T0 + 1, [[pay('7'), 'declined']])]);
    expect(declined.checkout.state).toBe('open');
    expect(hasUndecidedPayment(declined.checkout)).toBe(false);
    expect(run(declined.checkout, [list(T0 + 2, [[pay('7'), 'declined'], pay('8')])])).toMatchObject({ fulfilled: ['8'], held: {} });
  });

  it('looks every sweep while payable, then 15 and 60 minutes after expiry, and closes at the last', () => {
    let { checkout } = run(opened(), [list(T0 + 1)]);
    expect(checkout.nextCheckAtMs).toBe(T0 + 1 + POLICY.sweepEveryMs);
    ({ checkout } = run(checkout, [list(EXPIRES + MIN)]));
    expect(checkout.nextCheckAtMs).toBe(EXPIRES + 15 * MIN);
    ({ checkout } = run(checkout, [list(EXPIRES + 15 * MIN)]));
    expect(checkout).toMatchObject({ state: 'open', nextCheckAtMs: CLOSES });
    const last = run(checkout, [list(CLOSES)]);
    expect(last.checkout).toMatchObject({ state: 'closed', closedReason: 'unpaid' });
    expect(last.effects).toEqual(['close:order1.1']);
  });

  it('never closes on an unreadable or partial listing, however late, and tells a person once', () => {
    const late = [unreadable(T0 + 1), partial(CLOSES), unreadable(CLOSES + DAY), unreadable(CLOSES + 2 * DAY)];
    const result = run(opened(), late);
    expect(result.checkout.state).toBe('open');
    expect(result.effects).toEqual([`alert:incomplete:order1.1:${T0 + 1}`]);
  });

  it('never closes on a listing read before a newer one, whatever it shows', () => {
    const result = run(opened(), [unreadable(CLOSES + 5), list(CLOSES)]);
    expect(result.checkout).toMatchObject({ state: 'open', nextCheckAtMs: CLOSES + 5 + POLICY.sweepEveryMs });
  });

  it('does not close over a payment that a complete listing stopped showing: a person decides', () => {
    const result = run(opened(), [partial(T0 + 1, [pay('7')]), list(T0 + 2), list(CLOSES)]);
    expect(result).toMatchObject({ fulfilled: [], held: { 7: 'unclear' }, checkout: { closedReason: 'held' } });
  });

  it('tells a person once when a payment held as unclear turns out to have succeeded', () => {
    const { checkout } = run(opened(), [partial(T0 + 1, [pay('7')]), list(CLOSES)]);
    const later = run(checkout, [list(CLOSES + DAY, [pay('7')]), list(CLOSES + 2 * DAY, [pay('7')])]);
    expect(later).toMatchObject({ fulfilled: [], held: {}, checkout: { closedReason: 'held' } });
    expect(later.effects).toEqual(['alert:confirmed:sumit:test:7']);
  });

  it('treats a listing called complete that is unsure of a payment as incomplete', () => {
    expect(run(opened(), [list(CLOSES, [[pay('7'), 'unsure']])]).checkout).toMatchObject({ state: 'open', lastReadComplete: false });
  });
});

describe('listings that overlap or contradict each other', () => {
  it('a payment judged by an older listing still counts when it finishes after an empty one', () => {
    expect(run(opened(), [list(T0 + 5), list(T0 + 5, [pay('7')])]).fulfilled).toEqual(['7']);
    expect(run(opened(), [list(T0 + 5), list(T0 + 1, [pay('7')])]).fulfilled).toEqual(['7']);
  });

  it('an older listing never overrides what a newer one said of the same payment', () => {
    const result = run(opened(), [partial(T0 + 5, [pay('7')]), list(T0 + 1, [pay('7')])]);
    expect(result.fulfilled).toEqual([]);
    expect(run(result.checkout, [list(T0 + 6, [pay('7')])]).fulfilled).toEqual(['7']);
  });

  it('counts the failed one of two looks at the same time, whichever finishes first', () => {
    for (const both of [[list(T0 + 5), unreadable(T0 + 5)], [unreadable(T0 + 5), list(T0 + 5)]]) {
      expect(run(opened(), both).checkout.lastReadComplete).toBe(false);
    }
    expect(run(opened(), [list(T0 + 5), unreadable(T0 + 4)]).checkout.lastReadComplete).toBe(true);
  });

  it('decides nothing when listings read at once disagree', () => {
    const result = run(opened(), [list(T0 + 1, [[pay('7'), 'declined']]), list(T0 + 1, [pay('7')])]);
    expect(result).toMatchObject({ fulfilled: [], held: {} });
    expect(hasUndecidedPayment(result.checkout)).toBe(true);
    // The same payment twice in one listing, in versions that differ.
    expect(run(opened(), [list(T0 + 1, [pay('7'), pay('7', { amountMinor: 1 })])])).toMatchObject({ fulfilled: [], held: {} });
  });

  it('a success once seen never passes for a decline: it is held, not closed as unpaid', () => {
    const declined: Row[] = [[pay('7'), 'declined']];
    const result = run(opened(), [partial(T0 + 5, [pay('7')]), list(T0 + 1, [pay('7')]), list(T0 + 6, declined), list(CLOSES, declined)]);
    expect(result).toMatchObject({ fulfilled: [], held: { 7: 'unclear' }, checkout: { closedReason: 'held' } });
  });

  it.each<[string, CheckoutObservation[]]>([
    ['in one listing', [list(T0 + 1, [[pay('7'), 'declined'], pay('8', { customerId: 'c2' })])]],
    ['across listings', [list(T0 + 1, [[pay('7'), 'declined']]), list(T0 + 2, [pay('8', { customerId: 'c2' })])]],
    ['for one payment', [partial(T0 + 1, [pay('8')]), list(T0 + 2, [pay('8', { customerId: null })])]],
  ])('never fulfils when payments name different customers (%s)', (_name, observations) => {
    expect(run(opened(), observations)).toMatchObject({ fulfilled: [], held: { 8: 'unclear' }, checkout: { closedReason: 'held' } });
  });

  it('gives the same result whatever order the same listings finish in', () => {
    const listings = [
      partial(T0 + 1, [pay('7'), [pay('6'), 'declined']]),
      partial(T0 + 2, [pay('7'), [pay('6'), 'declined']]),
      unreadable(T0 + 3),
      list(T0 + 4, [pay('7'), [pay('6'), 'declined']]),
    ];
    const orders = (items: CheckoutObservation[]): CheckoutObservation[][] =>
      items.length < 2 ? [items] : items.flatMap((item, i) => orders(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]));
    expect(orders(listings)).toHaveLength(24);
    for (const order of orders(listings)) {
      expect(run(opened(), order)).toMatchObject({ fulfilled: ['7'], held: {}, checkout: { lastReadAtMs: T0 + 4 } });
    }
  });

  it('does not let a reading dated in the future hide the ones after it', () => {
    const { checkout } = decideCheckout(opened(), list(T0 + DAY), T0 + 1);
    expect(checkout.lastReadAtMs).toBe(T0 + 1);
  });
});

describe('a payment that arrives after the checkout ended', () => {
  it('fulfils an order that released nothing', () => {
    const result = run(closedUnpaid(), [list(CLOSES + DAY, [pay('7')])]);
    expect(result).toMatchObject({ fulfilled: ['7'], held: {}, checkout: { state: 'paid', closedReason: null } });
  });

  it('is held when the order may have released something', () => {
    expect(run(closedUnpaid({ latePayment: 'hold' }), [list(CLOSES + DAY, [pay('7')])])).toMatchObject({ fulfilled: [], held: { 7: 'late' } });
  });

  it('two at once are both held', () => {
    expect(run(closedUnpaid(), [list(CLOSES + DAY, [pay('7'), pay('8')])])).toMatchObject({ fulfilled: [], held: { 7: 'duplicate', 8: 'duplicate' } });
  });

  it('waits while another payment is undecided, then is fulfilled or held with it', () => {
    const waiting = run(closedUnpaid(), [list(CLOSES + DAY, [pay('7'), [pay('8'), 'unsure']], false)]);
    expect(waiting).toMatchObject({ fulfilled: [], held: {} });
    expect(hasUndecidedPayment(waiting.checkout)).toBe(true);
    expect(run(waiting.checkout, [list(CLOSES + 2 * DAY, [pay('7'), [pay('8'), 'declined']])]).fulfilled).toEqual(['7']);
    expect(run(waiting.checkout, [list(CLOSES + 2 * DAY, [pay('7'), pay('8')])]).held).toEqual({ 7: 'duplicate', 8: 'duplicate' });
    expect(run(waiting.checkout, [unreadable(WATCH_ENDS)]).held).toEqual({ 7: 'late', 8: 'unclear' });
  });

  it('waits for a complete listing, which may show another payment', () => {
    const waiting = run(closedUnpaid(), [list(CLOSES + DAY, [pay('7')], false)]);
    expect(waiting).toMatchObject({ fulfilled: [], held: {} });
    expect(run(waiting.checkout, [list(CLOSES + 2 * DAY, [pay('7')])]).fulfilled).toEqual(['7']);
    expect(run(waiting.checkout, [unreadable(WATCH_ENDS)]).held).toEqual({ 7: 'late' });
  });

  it('is held once another payment here is held: a person may already have granted that one', () => {
    const wrong = pay('7', { amountMinor: 1 });
    const result = run(closedUnpaid(), [list(CLOSES + DAY, [wrong]), list(CLOSES + 2 * DAY, [wrong, pay('8')])]);
    expect(result).toMatchObject({ fulfilled: [], held: { 7: 'wrong_amount', 8: 'late' } });
  });

  it('is held on a canceled checkout, also for an order that grants late payments', () => {
    const canceled = cancelCheckout(opened(), T0 + 1);
    if (canceled.status !== 'canceled') throw new Error(canceled.status);
    expect(run(canceled.checkout, [list(T0 + 2, [pay('7')])])).toMatchObject({ fulfilled: [], held: { 7: 'late' } });
  });

  it('is held once, as a duplicate, on a paid checkout', () => {
    const both = [pay('7'), pay('8')];
    const result = run(opened(), [list(T0 + 1, [pay('7')]), list(T0 + 2, both), list(T0 + 3, both)]);
    expect(result).toMatchObject({ fulfilled: ['7'], held: { 8: 'duplicate' } });
    expect(result.effects).toEqual(['fulfil:sumit:test:7', 'alert:hold:sumit:test:8']);
  });

  it('is watched for daily, and last at the end of the window', () => {
    let checkout = closedUnpaid();
    expect(checkout.nextCheckAtMs).toBe(CLOSES + DAY);
    ({ checkout } = run(checkout, [list(WATCH_ENDS - 1)]));
    expect(checkout.nextCheckAtMs).toBe(WATCH_ENDS);
    expect(run(checkout, [unreadable(WATCH_ENDS)]).checkout.nextCheckAtMs).toBe(WATCH_ENDS + DAY);
    ({ checkout } = run(checkout, [list(WATCH_ENDS)]));
    expect(checkout.nextCheckAtMs).toBeNull();
  });

  it('resumes an ended watch when a listing that finishes late names a payment', () => {
    const { checkout } = run(closedUnpaid(), [list(WATCH_ENDS + 5)]);
    expect(checkout.nextCheckAtMs).toBeNull();
    const resumed = decideCheckout(checkout, partial(WATCH_ENDS - 5, [pay('7')]), WATCH_ENDS + 6).checkout;
    expect(resumed.nextCheckAtMs).toBe(WATCH_ENDS + 6 + DAY);
  });
});

describe('a payment already recorded for another checkout', () => {
  it('counts for nothing here, and a person is told once', () => {
    const result = run(opened(), [list(T0 + 1, [pay('7')]), list(T0 + 2, [pay('7')])], { recordedElsewhere: ['7'] });
    expect(result).toMatchObject({ fulfilled: [], held: {}, checkout: { state: 'open' } });
    expect(result.effects).toEqual(['alert:elsewhere:order1.1:7']);
  });
});

describe('what is stored', () => {
  it('keeps only the payment facts of what an adapter hands over, and the ones it was decided on', () => {
    const raw = { ...pay('7'), cardNumber: 'x' } as ProviderPayment;
    const { checkout } = run(opened(), [list(T0 + 1, [raw]), list(T0 + 2, [pay('7', { amountMinor: 1 })])]);
    expect(checkout.payments).toEqual([{ payment: pay('7'), shown: 'succeeded', shownAtMs: T0 + 1, everSucceeded: true, decision: 'fulfilled' }]);
  });

  it('never changes the checkout it was given', () => {
    const before = run(opened(), [partial(T0 + 1, [pay('7')])]).checkout;
    const copy = structuredClone(before);
    decideCheckout(before, list(T0 + 2, [pay('7')]), T0 + 2, { recordedElsewhere: ['7'] });
    expect(before).toEqual(copy);
  });

  it('refuses times and payments it cannot judge', () => {
    expect(() => decideCheckout(opened(), list(Number.NaN), T0)).toThrow(TypeError);
    expect(() => decideCheckout(opened(), list(T0, [pay('')]), T0)).toThrow(TypeError);
    expect(() => decideCheckout(opened(), list(T0, [[pay('7'), 'ok' as Shown]]), T0)).toThrow(TypeError);
  });
});

describe('claimCheckout', () => {
  it('takes a due checkout for the lease, and only a due one', () => {
    const checkout = opened();
    const now = checkout.nextCheckAtMs!;
    expect(claimCheckout(checkout, now - 1, MIN)).toBeNull();
    expect(claimCheckout(checkout, now, MIN)).toMatchObject({ version: checkout.version + 1, nextCheckAtMs: now + MIN });
    expect(claimCheckout({ ...checkout, nextCheckAtMs: null }, now, MIN)).toBeNull();
  });
});

describe('a payment listed as not ours after it was listed as ours', () => {
  const listed = (readAtMs: number, listedElsewhere: readonly string[] | 'any'): CheckoutObservation => ({ status: 'read', readAtMs, complete: true, payments: [], listedElsewhere });
  it('waits, then is held for a person, and is never granted on the earlier sight', () => {
    const { checkout } = run(closedUnpaid(), [list(CLOSES + DAY, [pay('7')], false)]);
    expect(checkout.payments).toMatchObject([{ shown: 'succeeded', decision: null }]);
    for (const ids of [['7'], 'any'] as const) {
      const doubted = run(checkout, [listed(CLOSES + DAY + 1, ids)]);
      expect(doubted, String(ids)).toMatchObject({ fulfilled: [], held: {}, checkout: { lastReadComplete: false, payments: [{ shown: 'unsure' }] } });
      expect(run(doubted.checkout, [list(CLOSES + DAY + 2)]), String(ids)).toMatchObject({ fulfilled: [], held: { 7: 'unclear' } });
      expect(run(doubted.checkout, [list(CLOSES + DAY + 2, [pay('7')])]).fulfilled, String(ids)).toEqual(['7']);
    }
  });
  it('another id changes nothing, and a listing that does not show the payment does not grant it', () => {
    const { checkout } = run(closedUnpaid(), [list(CLOSES + DAY, [pay('7')], false)]);
    const other = run(checkout, [listed(CLOSES + DAY + 1, ['8'])]);
    expect(other).toMatchObject({ fulfilled: [], held: {}, checkout: { payments: [{ shown: 'succeeded' }] } });
    expect(run(other.checkout, [list(CLOSES + DAY + 2, [pay('7')])]).fulfilled).toEqual(['7']);
    expect(run(other.checkout, [list(WATCH_ENDS)])).toMatchObject({ fulfilled: [], held: { 7: 'late' } });
  });
  it('a paid checkout stays paid', () => {
    const { checkout } = run(opened(), [list(T0 + 1, [pay('7')])]);
    expect(run(checkout, [listed(T0 + 2, ['7'])])).toMatchObject({ fulfilled: [], held: {}, checkout: { state: 'paid', winningPaymentId: '7' } });
  });
  it('an older listing that finishes late never grants by itself; the next one does', () => {
    const newer = run(closedUnpaid(), [list(CLOSES + DAY + 1)]).checkout;
    const late = run(newer, [list(CLOSES + DAY, [pay('7')])]);
    expect(late).toMatchObject({ fulfilled: [], held: {}, checkout: { closedReason: 'unpaid' } });
    expect(late.checkout.nextCheckAtMs).not.toBeNull();
    expect(run(late.checkout, [list(CLOSES + DAY + 2, [pay('7')])]).fulfilled).toEqual(['7']);
  });
});
