import { describe, expect, it } from 'vitest';
import { agreementProblem, agreementUndecided, canCancel, createPayments, periodDelivery, stillRenews } from '../src/core/index.js';
import { DAY, HOUR, minute, paypal, plan, policy, world } from './fake-paypal.js';
import { providerError } from '../src/types/provider-result.js';
import { fixture } from './runtime-fixture.js';
import { setup as sumit } from './subscription-runtime-fixture.js';

const key = (sale: { id: string }) => `paypal:M:${sale.id}`;
const owner = { by: 'owner', note: 'checked at PayPal' };
const booked = (w: ReturnType<typeof world>, sale: { id: string }, factVersion: number, amountMinor = 500) =>
  w.runtime.refunds.recordExternalRefund(key(sale), {
    factVersion, by: 'owner', reference: 'R-' + sale.id, evidence: 'dashboard', effectiveAtMs: w.clock.ms, amountMinor, currency: 'ILS',
  });

describe('first payment', () => {
  it('grants at once and gives access until the date PayPal names', async () => {
    const w = world();
    const sale = await w.live();
    expect(w.grants).toEqual([key(sale)]);
    const sub = await w.sub();
    expect(sub).toMatchObject({ status: 'live', paidEndMs: w.month(w.start), account: paypal });
    expect(w.entitled).toEqual([w.month(w.start) + policy.graceDays * DAY]);
    expect((await w.storage.get('checkout', 'o1.1'))).toMatchObject({ state: 'paid', winningPaymentId: sale.id, nextCheckAtMs: null });
    expect(await w.runtime.settle('o1.1')).toMatchObject({ fulfilled: true });
  });

  it('waits for a sale that is listed late, without any webhook', async () => {
    const w = world();
    w.state.lag = 40 * minute;
    await w.subscribe();
    w.approve('I-1');
    await w.webhook('I-1');
    expect(w.grants).toEqual([]);
    expect(await w.subscribe()).toEqual({ status: 'checking' });
    await w.pass(2 * HOUR, 5 * minute);
    expect(w.grants).toHaveLength(1);
  });

  it('decides nothing twice when webhooks repeat and race', async () => {
    const w = world();
    await w.subscribe();
    w.approve('I-1');
    await Promise.allSettled([1, 2, 3, 4].map(() => w.webhook('I-1')));
    await w.pass(HOUR, 5 * minute);
    expect(w.grants).toHaveLength(1);
    expect((await w.sub()).periods).toHaveLength(1);
  });

  it('reuses the open page and refuses another plan or a second provider', async () => {
    const w = world();
    const first = await w.subscribe();
    expect(await w.subscribe()).toEqual(first);
    expect(await w.subscribe({ plan: { ...plan, amountMinor: 900 } })).toEqual({ status: 'order_changed' });
    w.state.down = true;
    expect(await w.subscribe()).toEqual({ status: 'checking' });
  });

  it('completes a purchase approved just before the deadline and seen after it', async () => {
    const w = world();
    w.state.lag = 5 * HOUR;
    await w.subscribe();
    w.clock.ms += 3 * HOUR - minute;
    w.approve('I-1');
    await w.pass(8 * HOUR);
    expect(w.grants).toHaveLength(1);
    expect((await w.sub()).status).toBe('live');
  });

  it('ends an unpaid page and lets the buyer start again', async () => {
    const w = world();
    await w.subscribe();
    await w.pass(4 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'ended', endedReason: 'not_paid' });
    expect(await w.storage.get('checkout', 'o1.1')).toMatchObject({ state: 'closed', closedReason: 'unpaid' });
    expect(await w.subscribe()).toMatchObject({ status: 'redirect' });
  });

  it('cancels an approved agreement that never charged', async () => {
    const w = world();
    await w.subscribe();
    Object.assign(w.agreements.get('I-1')!, { status: 'active', statusAtMs: w.clock.ms });
    await w.pass(23 * HOUR);
    expect(w.cancels).toEqual([]);
    await w.pass(3 * HOUR);
    expect(w.cancels).toEqual(['I-1']);
    expect((await w.sub()).status).toBe('ended');
    expect(w.alerts).toContain('order_failed');
  });

  it('keeps and follows an agreement whose answer came after the page was closed', async () => {
    const w = world();
    w.state.beforeAnswer = async () => { await w.runtime.requestCancel('buyer', 1, 'user', 'changed my mind'); };
    expect(await w.subscribe()).toMatchObject({ status: 'closed' });
    expect((await w.sub()).agreement).toMatchObject({ id: 'I-1', closedAtMs: null });
    w.clock.ms += HOUR;
    const sale = w.approve('I-1');
    await w.pass(2 * DAY);
    expect(w.cancels).toEqual(['I-1']);
    expect(w.grants).toEqual([]);
    expect((await w.fact(sale)).disposition).toMatchObject({ status: 'held', hold: { reason: 'late' } });
    expect((await w.subscriber()).owed).toMatchObject([{ kind: 'refund', paymentKey: key(sale) }]);
  });

  it('learns the agreement from the provider when our own answer is late or lost', async () => {
    for (const lost of [false, true]) {
      const w = world();
      w.state.loseCreate = lost;
      w.state.beforeAnswer = async () => {
        const { reference } = w.agreements.get('I-1')!;
        expect(await w.runtime.observeAgreement(reference, { ...paypal, merchantAccount: 'other' }, 'I-1')).toBeNull();
        expect(await w.runtime.observeAgreement(reference, paypal, 'I-1')).not.toBeNull();
        expect(await w.runtime.observeAgreement(reference, paypal, 'I-9')).toBeNull();
      };
      expect((await w.subscribe()).status === 'redirect').toBe(!lost);
      expect(await w.sub()).toMatchObject({ status: 'awaiting_first_payment', stop: null, agreement: { id: 'I-1' } });
      await w.pass(4 * HOUR);
      expect(await w.sub()).toMatchObject({ status: 'ended', endedReason: 'not_paid', agreement: { id: 'I-1', closedAtMs: null } });
      expect(w.alerts).toEqual([]);
    }
  });

  it('ends a page whose answer was lost', async () => {
    const w = world();
    w.state.loseCreate = true;
    await w.subscribe();
    await w.pass(4 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'ended', agreement: { id: null } });
  });
});

describe('an old approval link', () => {
  it('holds a late first charge, cancels the agreement and closes after the refund', async () => {
    const w = world();
    await w.subscribe();
    await w.pass(2 * DAY);
    const sale = w.approve('I-1');
    // Approved and cancelled again between two looks.
    Object.assign(w.agreements.get('I-1')!, { status: 'cancelled', statusAtMs: w.clock.ms + minute });
    await w.pass(4 * DAY);
    expect(w.grants).toEqual([]);
    const fact = await w.fact(sale);
    expect(fact.disposition).toMatchObject({ hold: { reason: 'late' } });
    expect((await w.sub()).agreement!.closedAtMs).toBeNull();
    expect(await booked(w, sale, fact.version)).toMatchObject({ ok: true });
    await w.pass(DAY);
    expect((await w.sub()).agreement!.closedAtMs).not.toBeNull();
    expect((await w.subscriber()).owed.every((o) => o.resolution)).toBe(true);
    expect(w.reversals).toEqual([]);
  });

  it.each([true, false])('completes a charge made in time only when nothing newer was bought (newer=%s)', async (newer) => {
    const w = world();
    w.state.lag = 5 * HOUR;
    await w.subscribe();
    // PayPal's own state lags too, so the page ends as unpaid first.
    const at = w.clock.ms + HOUR;
    await w.pass(4 * HOUR);
    const sale = w.approve('I-1', at);
    if (newer) {
      w.state.lag = 0;
      await w.subscribe();
      w.approve('I-2');
      await w.webhook('I-2');
    }
    await w.pass(3 * DAY);
    expect(w.grants.includes(key(sale))).toBe(!newer);
    if (newer) expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'late' } });
    expect(w.grants).toHaveLength(1);
  });
});

describe('renewals', () => {
  it('extends access for each month, also when PayPal charged on a retry', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start), third = w.month(second);
    await w.pass(second + 10 * DAY - w.clock.ms, 6 * HOUR);
    // The retry of 10 Feb's charge: the next one is still due on 10 March.
    w.charge('I-1');
    await w.pass(2 * DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'live', paidEndMs: third });
    w.clock.ms = third;
    w.charge('I-1');
    await w.pass(DAY, 6 * HOUR);
    expect(w.grants).toHaveLength(3);
    expect((await w.sub()).paidEndMs).toBe(w.month(third));
    expect((await w.sub()).periods.map((p) => p.index)).toEqual([0, 1, 2]);
  });

  it('delivers two renewals found together in the order they were charged', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start), third = w.month(second);
    const b = w.charge('I-1', { at: second }), c = w.charge('I-1', { at: third });
    w.clock.ms = third + HOUR;
    await w.sweep();
    // The first is admitted alone. The second waits for its delivery.
    expect(w.grants.slice(1)).toEqual([key(b)]);
    await w.pass(HOUR, 5 * minute);
    expect(w.grants.slice(1)).toEqual([key(b), key(c)]);
    expect((await w.sub()).paidEndMs).toBe(w.month(third));
  });

  it('does not end for non-payment a renewal it had not looked for yet', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start);
    w.charge('I-1', { at: second });
    w.clock.ms = second + 20 * DAY;
    await w.pass(HOUR, 5 * minute);
    expect(w.grants).toHaveLength(2);
    expect(w.cancels).toEqual([]);
  });

  it('stops successors while a renewal is blocked, then delivers it once the owner grants it', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start), third = w.month(second);
    const b = w.charge('I-1', { at: second }), c = w.charge('I-1', { at: third });
    w.state.block = key(b);
    w.clock.ms = third;
    await w.pass(3 * HOUR);
    expect(w.grants).toHaveLength(1);
    expect((await w.sub()).paidEndMs).toBe(second);
    expect(agreementUndecided((await w.sub()).agreement!, second)).toBe(true);
    expect(await periodDelivery(w.storage, key(b))).toBe('not_delivered');
    w.state.block = '';
    const page = await w.runtime.openHolds(10);
    expect(page.rows).toMatchObject([{ paymentKey: key(b), actions: expect.arrayContaining(['fulfilled', 'dismissed']) }]);
    expect(await w.runtime.resolveHold({ paymentKey: key(b), action: 'fulfilled', ...owner })).toEqual({ ok: true });
    expect(await w.runtime.resolveHold({ paymentKey: key(b), action: 'fulfilled', ...owner })).toMatchObject({ ok: false });
    await w.pass(HOUR, 5 * minute);
    expect(w.grants.slice(1)).toEqual([key(b), key(c)]);
    expect(agreementUndecided((await w.sub()).agreement!, third)).toBe(false);
    expect(agreementUndecided((await w.sub()).agreement!, w.clock.ms + 1)).toBe(true);
    // The released delivery is another effect than the blocked one.
    const last = async (sale: { id: string }) => periodDelivery(w.storage, key(sale));
    expect(await last(b)).toBe('delivered');
    expect(await w.storage.get('effect', `period_paid:${key(b)}:r2`)).toMatchObject({ result: 'granted' });
    expect(await last(c)).toBe('delivered');
  });

  it('continues past a dismissed renewal, which gives no paid time', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start), third = w.month(second);
    const b = w.charge('I-1', { at: second, amountMinor: 400 });
    w.clock.ms = second;
    await w.pass(HOUR);
    expect((await w.fact(b)).disposition).toMatchObject({ hold: { reason: 'wrong_amount' } });
    expect(await w.runtime.resolveHold({ paymentKey: key(b), action: 'fulfilled', ...owner })).toMatchObject({ ok: false });
    expect(await w.runtime.resolveHold({ paymentKey: key(b), action: 'dismissed', ...owner })).toEqual({ ok: true });
    const c = w.charge('I-1', { at: third });
    w.clock.ms = third;
    await w.pass(DAY);
    expect(w.grants.slice(1)).toEqual([key(c)]);
  });

  it('follows existing subscriptions when sales are closed', async () => {
    const w = world();
    await w.live();
    w.state.salesOpen = false;
    w.clock.ms = w.month(w.start);
    w.charge('I-1');
    await w.pass(DAY);
    expect(w.grants).toHaveLength(2);
    expect(await w.subscribe({ subjectId: 'other' })).toEqual({ status: 'unavailable' });
  });
});

describe('money that went back', () => {
  it.each(['refund', 'dispute'] as const)('never grants a sale with an unbooked %s', async (kind) => {
    const w = world();
    await w.subscribe();
    const sale = w.approve('I-1');
    await w.refundEvent(sale, kind);
    await w.webhook('I-1');
    await w.pass(DAY);
    expect(w.grants).toEqual([]);
    expect(w.entitled).toEqual([]);
    expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'unclear' } });
  });

  it('grants a disputed sale only after the owner handled the event', async () => {
    const w = world();
    await w.subscribe();
    const sale = w.approve('I-1');
    await w.refundEvent(sale, 'dispute');
    await w.webhook('I-1');
    const grant = () => w.runtime.resolveHold({ paymentKey: key(sale), action: 'fulfilled', ...owner });
    expect(await grant()).toMatchObject({ ok: false });
    await w.runtime.markHandled(`paypal:M:E-${sale.id}`, owner);
    expect(await grant()).toEqual({ ok: true });
    expect(w.grants).toEqual([key(sale)]);
    expect((await w.sub()).status).toBe('live');
  });

  it('stops a delivery when the refund is seen between the decision and the grant', async () => {
    const w = world();
    await w.live();
    const second = w.month(w.start);
    w.clock.ms = second;
    const sale = w.charge('I-1');
    const commit = w.storage.commit.bind(w.storage);
    let told = false;
    w.storage.commit = async (records) => {
      const written = await commit(records);
      if (written && !told && records.some((r) => r.type === 'effect' && r.id === `period_paid:${key(sale)}`)) {
        told = true;
        await w.refundEvent(sale);
      }
      return written;
    };
    await w.webhook('I-1');
    expect(told).toBe(true);
    expect(w.grants).toHaveLength(1);
    expect(await w.sub()).toMatchObject({ paidEndMs: second });
    expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'blocked' } });
  });

  it('tells the owner once about a refund found only by reading', async () => {
    const w = world();
    const sale = await w.live();
    w.agreements.get('I-1')!.sales[0].status = 'refunded';
    await w.pass(3 * DAY);
    expect(w.alerts.filter((a) => a === 'provider_event')).toHaveLength(1);
    expect(await w.runtime.listUnhandled()).toMatchObject([{ captureId: sale.id, source: 'read' }]);
  });

  it('ends the subscription when the latest period is refunded, and not for an earlier one', async () => {
    const w = world();
    const first = await w.live();
    w.clock.ms = w.month(w.start);
    const second = w.charge('I-1');
    await w.pass(DAY);
    expect(await booked(w, first, (await w.fact(first)).version)).toMatchObject({ ok: true });
    await w.pass(DAY);
    expect((await w.sub()).stop).toBeNull();
    expect(await booked(w, second, (await w.fact(second)).version)).toMatchObject({ ok: true });
    await w.pass(DAY);
    expect(w.cancels).toEqual(['I-1']);
    expect(await w.sub()).toMatchObject({ status: 'ended', stop: { reason: 'reversed' } });
    expect(w.reversals).toEqual([key(first), key(second)]);
  });

  it('never starts a refund by itself', async () => {
    const w = world();
    const sale = await w.live();
    expect(await w.runtime.refunds.requestRefund({ paymentKey: key(sale), requestId: 'x', amountMinor: 500, currency: 'ILS', reason: 'r', by: 'owner' })).toMatchObject({ ok: false });
  });
});

describe('ending', () => {
  it('keeps the paid month after a cancel and lets the buyer subscribe again when it ends', async () => {
    const w = world();
    await w.live();
    expect(stillRenews(await w.sub())).toBe(true);
    await w.runtime.requestCancel('buyer', 1, 'user', 'enough');
    expect(stillRenews(await w.sub())).toBe(false);
    await w.pass(HOUR);
    expect(w.cancels).toEqual(['I-1']);
    expect(await w.sub()).toMatchObject({ status: 'live', entitledUntilMs: w.month(w.start), agreement: { status: 'cancelled', cancelAtMs: null } });
    expect(await w.subscribe()).toEqual({ status: 'already_subscribed' });
    await w.pass(32 * DAY, 12 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'ended', endedReason: 'stopped' });
    expect(await w.subscribe()).toMatchObject({ status: 'redirect' });
  });

  it('believes a cancel only when a read shows it', async () => {
    const w = world();
    await w.live();
    w.state.loseCancel = true;
    await w.runtime.requestCancel('buyer', 1, 'user', 'enough');
    await w.pass(9 * HOUR);
    expect(w.cancels).toHaveLength(3);
    expect(w.alerts).toContain('order_unresolved');
    expect((await w.sub()).agreement!.status).toBe('active');
    expect(agreementProblem((await w.sub()).agreement!)).toBe('still_billable');
    w.state.loseCancel = false;
    await w.pass(25 * HOUR);
    expect((await w.sub()).agreement!.status).toBe('cancelled');
    expect(agreementProblem((await w.sub()).agreement!)).toBeNull();
  });

  it('grants a sale paid a minute before the cancel and listed after it', async () => {
    const w = world();
    w.state.lag = HOUR;
    await w.subscribe();
    w.approve('I-1');
    w.clock.ms += minute;
    await w.runtime.requestCancel('buyer', 1, 'user', 'oops');
    await w.pass(DAY);
    expect(w.grants).toHaveLength(1);
    expect(w.cancels).toEqual(['I-1']);
    expect(await w.sub()).toMatchObject({ status: 'live', entitledUntilMs: w.month(w.start) });
  });

  it('holds a charge made after the stop', async () => {
    const w = world();
    await w.live();
    w.clock.ms = w.month(w.start) - HOUR;
    await w.runtime.requestCancel('buyer', 1, 'user', 'enough');
    w.clock.ms += HOUR;
    const sale = w.charge('I-1');
    await w.pass(DAY);
    expect(w.grants).toHaveLength(1);
    expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'late' } });
    expect((await w.subscriber()).owed).toMatchObject([{ kind: 'refund' }]);
    expect((await w.sub()).status).toBe('ended');
  });

  it('records a cancel the buyer made at PayPal', async () => {
    const w = world();
    await w.live();
    w.clock.ms += 5 * DAY;
    Object.assign(w.agreements.get('I-1')!, { status: 'cancelled', statusAtMs: w.clock.ms });
    await w.webhook('I-1');
    expect(await w.sub()).toMatchObject({ status: 'live', stop: { by: 'customer_at_provider' }, entitledUntilMs: w.month(w.start) });
    expect(w.cancels).toEqual([]);
  });

  it('ends a suspended subscription after the grace and the unpaid deadline', async () => {
    const w = world();
    await w.live();
    const end = w.month(w.start);
    w.clock.ms = end;
    Object.assign(w.agreements.get('I-1')!, { status: 'suspended', statusAtMs: end });
    await w.pass(policy.endUnpaidAfterDays * DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ entitledUntilMs: end + policy.graceDays * DAY, stop: null });
    await w.pass(2 * DAY, 6 * HOUR);
    expect(w.cancels).toEqual(['I-1']);
    expect(await w.sub()).toMatchObject({ status: 'ended', endedReason: 'unpaid' });
  });

  it('withdraws the unpaid stop when a renewal charged before it is found before the cancel is sent', async () => {
    const w = world();
    await w.live();
    let late: { id: string } | undefined;
    // The cron decides that nobody paid. The webhook finds the charge before the cancel leaves.
    const commit = w.storage.commit.bind(w.storage);
    w.storage.commit = async (records) => {
      const written = await commit(records);
      const stopped = records.some((r) => r.type === 'subscriber' && r.subscriptions[0].stop?.reason === 'unpaid');
      if (written && stopped && !late) {
        late = w.charge('I-1', { at: w.clock.ms - HOUR });
        await w.webhook('I-1');
      }
      return written;
    };
    await w.pass(50 * DAY, 6 * HOUR);
    expect(late).toBeDefined();
    expect(w.grants).toEqual(['paypal:M:S1', 'paypal:M:S2']);
    expect(w.cancels).toEqual([]);
    expect(await w.sub()).toMatchObject({ status: 'live', stop: null, agreement: { status: 'active', cancelAtMs: null } });
  });

  it('cancels an unpaid agreement although a charge made after the stop waits for its refund', async () => {
    const w = world();
    await w.live();
    let late: { id: string } | undefined;
    const commit = w.storage.commit.bind(w.storage);
    w.storage.commit = async (records) => {
      const written = await commit(records);
      const stopped = records.some((r) => r.type === 'subscriber' && r.subscriptions[0].stop?.reason === 'unpaid');
      if (written && stopped && !late) {
        late = w.charge('I-1', { at: w.clock.ms });
        await w.webhook('I-1');
      }
      return written;
    };
    await w.pass(50 * DAY, 6 * HOUR);
    expect(late).toBeDefined();
    expect((await w.fact(late!)).disposition).toMatchObject({ hold: { reason: 'late', resolution: null } });
    expect(w.cancels).toEqual(['I-1']);
    expect(await w.sub()).toMatchObject({ status: 'ended' });
  });

  it('withdraws the unpaid stop although a cancel was tried, once a later look shows it never arrived', async () => {
    const w = world();
    await w.live();
    const paid = w.clock.ms;
    const { provider } = w.source;
    const { cancelAgreement } = provider;
    let tried = 0;
    provider.cancelAgreement = async () => {
      tried++;
      // The charge was made in time and is listed only now.
      w.charge('I-1', { at: w.clock.ms - HOUR });
      return providerError('not_sent', 'no connection');
    };
    while (!tried && w.clock.ms < paid + 60 * DAY) await w.pass(6 * HOUR, 6 * HOUR);
    provider.cancelAgreement = cancelAgreement;
    expect(tried).toBe(1);
    await w.pass(DAY);
    expect(w.grants).toHaveLength(2);
    expect(w.cancels).toEqual([]);
    expect(await w.sub()).toMatchObject({ status: 'live', stop: null, agreement: { status: 'active', cancelAtMs: null } });
  });

  it('sends no agreement cancel that waited too long to leave', async () => {
    const w = world();
    await w.live();
    const commit = w.storage.commit.bind(w.storage);
    let paused = false;
    w.storage.commit = async (records) => {
      const written = await commit(records);
      if (written && !paused && records.some((r) => r.type === 'attempt' && r.operation === 'cancel_agreement')) {
        paused = true;
        w.clock.ms += 10 * minute;
      }
      return written;
    };
    await w.runtime.requestCancel('buyer', 1, 'user', 'enough');
    await w.sweep();
    expect(paused).toBe(true);
    expect(w.cancels).toEqual([]);
    await w.pass(2 * HOUR);
    expect(w.cancels).toEqual(['I-1']);
  });

  it('lets a buyer cancel whatever may still charge them', async () => {
    const w = world();
    await w.subscribe();
    expect(canCancel(await w.sub())).toBe(false);
    w.approve('I-1').amountMinor = 700;
    await w.webhook('I-1');
    // The first charge is held for its amount, and PayPal keeps billing.
    expect(await w.sub()).toMatchObject({ status: 'awaiting_first_payment' });
    expect(canCancel(await w.sub())).toBe(true);
    await w.runtime.requestCancel('buyer', 1, 'user', 'enough');
    expect(canCancel(await w.sub())).toBe(false);
    await w.pass(DAY);
    expect(w.cancels).toEqual(['I-1']);
  });

  it('says a first payment was granted also when it took the owner to release it', async () => {
    const w = world();
    await w.subscribe();
    w.state.block = 'paypal:M:S1';
    w.approve('I-1');
    await w.webhook('I-1');
    expect(await w.runtime.settle('o1.1')).toMatchObject({ fulfilled: false, state: 'held' });
    w.state.block = '';
    await w.runtime.resolveHold({ paymentKey: 'paypal:M:S1', action: 'fulfilled', by: 'owner', note: 'seen' });
    await w.pass(HOUR);
    expect(w.grants).toEqual(['paypal:M:S1']);
    expect(await w.runtime.settle('o1.1')).toMatchObject({ fulfilled: true, state: 'paid' });
  });

  it('tells the return page what the agreement shows', async () => {
    const w = world();
    await w.subscribe();
    expect(await w.runtime.settle('o1.1')).toMatchObject({ state: 'open' });
    w.state.down = true;
    expect(await w.runtime.settle('o1.1')).toMatchObject({ state: 'unreachable' });
    w.state.down = false;
    w.state.lag = 10 * minute;
    w.approve('I-1');
    expect(await w.runtime.settle('o1.1')).toMatchObject({ state: 'confirming', fulfilled: false });
    await w.pass(HOUR, 10 * minute);
    expect(await w.runtime.settle('o1.1')).toMatchObject({ state: 'paid', fulfilled: true });
  });

  it('reports an agreement nobody can read, and concludes nothing from it', async () => {
    const w = world();
    await w.live();
    w.state.down = true;
    w.clock.ms = w.month(w.start);
    await w.pass(30 * DAY, 6 * HOUR);
    expect(w.alerts.filter((a) => a === 'listing_incomplete')).toHaveLength(1);
    expect(await w.sub()).toMatchObject({ status: 'live', stop: null });
    expect(agreementProblem((await w.sub()).agreement!)).toBe('unreadable');
  });

  it('reports a second outage too', async () => {
    const w = world();
    await w.live();
    const reports = () => w.alerts.filter((a) => a === 'listing_incomplete').length;
    for (const outage of [1, 2]) {
      w.clock.ms = Math.max(w.clock.ms, w.month(w.start));
      w.state.down = true;
      await w.pass(3 * DAY, 6 * HOUR);
      expect(reports()).toBe(outage);
      w.state.down = false;
      await w.pass(2 * DAY, 6 * HOUR);
      expect(agreementProblem((await w.sub()).agreement!)).toBeNull();
    }
  });

  it('does not believe that an approved agreement vanished', async () => {
    const w = world();
    await w.live();
    w.agreements.get('I-1')!.status = 'missing';
    await w.pass(2 * DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'live', stop: null, agreement: { status: 'active' } });
    expect((await w.sub()).agreement!.unreadableSinceMs).not.toBeNull();
    w.agreements.get('I-1')!.status = 'active';
    await w.pass(DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'live', stop: null, agreement: { unreadableSinceMs: null } });
  });

  it('cancels an agreement that was closed as missing and is active after all', async () => {
    const w = world();
    await w.subscribe();
    w.agreements.get('I-1')!.status = 'missing';
    await w.pass(8 * DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ status: 'ended', agreement: { nextReadAtMs: null } });
    Object.assign(w.agreements.get('I-1')!, { status: 'active', statusAtMs: w.clock.ms });
    await w.webhook('I-1');
    expect((await w.sub()).agreement!.closedAtMs).toBeNull();
    await w.pass(2 * HOUR);
    expect(w.cancels).toEqual(['I-1']);
    await w.pass(3 * DAY, 6 * HOUR);
    expect(await w.sub()).toMatchObject({ agreement: { status: 'cancelled', nextReadAtMs: null } });
  });

  it.each([true, false])('is quiet after an erasure only once nothing can be charged (approved=%s)', async (approved) => {
    const w = world();
    await w.subscribe();
    if (approved) {
      w.approve('I-1');
      await w.webhook('I-1');
    }
    w.state.erased = true;
    await w.runtime.requestErasure('buyer');
    await w.pass(HOUR);
    expect(w.quiet).toEqual([]);
    await w.pass(3 * DAY);
    expect(w.quiet).toEqual(approved ? ['buyer'] : []);
    if (approved) return;
    w.agreements.get('I-1')!.status = 'missing';
    await w.pass(8 * DAY, 6 * HOUR);
    expect(w.quiet).toEqual(['buyer']);
  });
});

describe('reviewed races and boundaries', () => {
  it('holds a first charge approved after the deadline, also when nobody had closed the page yet', async () => {
    const w = world();
    await w.subscribe();
    w.clock.ms += 4 * HOUR;
    const sale = w.approve('I-1');
    await w.webhook('I-1');
    expect(w.grants).toEqual([]);
    expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'late' } });
    expect((await w.subscriber()).owed).toMatchObject([{ kind: 'refund', paymentKey: key(sale) }]);
    expect(await w.sub()).toMatchObject({ status: 'ended', endedReason: 'not_paid' });
    expect(await w.storage.get('checkout', 'o1.1')).toMatchObject({ state: 'closed' });
    await w.sweep();
    expect(w.cancels).toEqual(['I-1']);
  });

  it('opens no second subscription while an old sale is being delivered', async () => {
    const w = world();
    await w.subscribe();
    w.clock.ms += 4 * HOUR;
    await w.sweep();
    w.approve('I-1', w.start + HOUR);
    const commit = w.storage.commit.bind(w.storage);
    let second: unknown;
    w.storage.commit = async (records) => {
      const written = await commit(records);
      if (written && !second && records.some((r) => r.type === 'effect' && r.task.kind === 'period_paid')) {
        second = true;
        second = await w.subscribe();
      }
      return written;
    };
    await w.webhook('I-1');
    expect(second).toEqual({ status: 'checking' });
    expect((await w.subscriber()).subscriptions).toMatchObject([{ status: 'live' }]);
  });

  /** Two pages closed as unpaid. Both were approved in time, and PayPal shows it only now. */
  async function twoLateFinds() {
    const w = world();
    await w.subscribe();
    await w.pass(4 * HOUR);
    await w.subscribe();
    await w.pass(4 * HOUR);
    return { w, a: w.approve('I-1', w.start + HOUR), b: w.approve('I-2', w.start + 5 * HOUR) };
  }
  /** Run something between the decision to grant a sale and its delivery. */
  function beforeDelivery(w: ReturnType<typeof world>, sale: { id: string }, act: () => Promise<unknown>) {
    const commit = w.storage.commit.bind(w.storage);
    const seen = { result: undefined as unknown };
    let done = false;
    w.storage.commit = async (records) => {
      const written = await commit(records);
      if (written && !done && records.some((r) => r.type === 'effect' && r.id === `period_paid:${key(sale)}`)) {
        done = true;
        seen.result = await act();
      }
      return written;
    };
    return seen;
  }

  it.each([
    ['the newer is found first', 'I-2', 'I-1', false],
    ['the newer is still being delivered', 'I-2', 'I-1', true],
    ['the older is found first', 'I-1', 'I-2', false],
    ['the older is still being delivered', 'I-1', 'I-2', true],
  ])('starts one subscription when two closed pages were paid in time and %s', async (_, first, second, between) => {
    const { w, a, b } = await twoLateFinds();
    const [won, late] = first === 'I-1' ? [a, b] : [b, a];
    if (between) beforeDelivery(w, won, () => w.webhook(second));
    await w.webhook(first);
    await w.webhook(second);
    expect(w.grants).toEqual([key(won)]);
    expect((await w.subscriber()).subscriptions.map((s) => s.status).sort()).toEqual(['ended', 'live']);
    expect((await w.fact(late)).disposition).toMatchObject({ hold: { reason: 'late' } });
    expect((await w.subscriber()).owed).toMatchObject([{ kind: 'refund', paymentKey: key(late) }]);
  });

  it.each([true, false])('does not let the owner release a held sale beside another one (during its delivery=%s)', async (between) => {
    for (const [held, other] of [['I-1', 'I-2'], ['I-2', 'I-1']]) {
      const { w, a, b } = await twoLateFinds();
      const [sale, won] = held === 'I-1' ? [a, b] : [b, a];
      w.state.block = key(sale);
      await w.webhook(held);
      w.state.block = '';
      expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'blocked' } });
      const release = () => w.runtime.resolveHold({ paymentKey: key(sale), action: 'fulfilled', ...owner });
      const seen = between ? beforeDelivery(w, won, release) : { result: undefined };
      await w.webhook(other);
      expect(between ? seen.result : await release()).toMatchObject({ ok: false });
      expect(w.grants).toEqual([key(won)]);
    }
  });

  it('does not let the owner revive an old subscription beside a newer one', async () => {
    const w = world();
    await w.subscribe();
    const at = w.start + HOUR;
    await w.pass(4 * HOUR);
    const sale = w.approve('I-1', at);
    w.state.block = key(sale);
    await w.webhook('I-1');
    expect((await w.fact(sale)).disposition).toMatchObject({ hold: { reason: 'blocked' } });
    w.state.block = '';
    await w.subscribe();
    w.approve('I-2');
    await w.webhook('I-2');
    expect(await w.runtime.resolveHold({ paymentKey: key(sale), action: 'fulfilled', ...owner })).toMatchObject({ ok: false });
    expect((await w.subscriber()).subscriptions.map((s) => s.status)).toEqual(['ended', 'live']);
  });

  it('ends a period where its cycle ends, however late the next charge came', async () => {
    const w = world();
    await w.live();
    const end = w.month(w.start);
    const next = w.month(end);
    w.charge('I-1', { at: end });
    w.charge('I-1', { at: next + 10 * DAY, status: 'refunded' });
    w.clock.ms = next + 11 * DAY;
    await w.pass(2 * HOUR);
    expect((await w.sub()).paidEndMs).toBe(next);
  });

  it('counts a charge on a retry from the start of its cycle, also after a cancel', async () => {
    const w = world();
    await w.live();
    const end = w.month(w.start);
    w.clock.ms = end + 10 * DAY;
    w.charge('I-1');
    Object.assign(w.agreements.get('I-1')!, { status: 'cancelled', statusAtMs: w.clock.ms + minute });
    w.clock.ms += 2 * minute;
    await w.webhook('I-1');
    expect((await w.sub()).paidEndMs).toBe(w.month(end));
  });

  it('gives a sale the owner releases the date PayPal names', async () => {
    const w = world();
    w.clock.ms = Date.parse('2026-02-10T10:00:00Z');
    await w.subscribe();
    const sale = w.approve('I-1');
    await w.refundEvent(sale, 'dispute');
    await w.webhook('I-1');
    await w.runtime.markHandled(`paypal:M:E-${sale.id}`, owner);
    expect(await w.runtime.resolveHold({ paymentKey: key(sale), action: 'fulfilled', ...owner })).toEqual({ ok: true });
    expect((await w.sub()).paidEndMs).toBe(Date.parse('2026-03-10T10:00:00Z'));
  });

  it('takes back a grant whose answer was lost before the refund came', async () => {
    const w = world();
    await w.subscribe();
    const sale = w.approve('I-1');
    const commit = w.storage.commit.bind(w.storage);
    let lost = false;
    w.storage.commit = async (records) => {
      if (!lost && records.some((r) => r.type === 'effect' && r.task.kind === 'period_paid' && r.doneAtMs !== null)) {
        lost = true;
        throw Error('crash');
      }
      return commit(records);
    };
    await w.webhook('I-1').catch(() => {});
    expect(w.grants).toHaveLength(1);
    await w.refundEvent(sale);
    await w.pass(3 * HOUR);
    expect((await w.sub()).agreement!.sales[0]).toMatchObject({ decision: 'granted', delivered: true });
    expect(await booked(w, sale, (await w.fact(sale)).version)).toMatchObject({ ok: true });
    await w.sweep();
    expect(w.reversals).toEqual([key(sale)]);
  });

  /** The app granted, its answer was lost, and the whole sale is booked as refunded before the retry. */
  async function refundedBeforeTheRetry(w: ReturnType<typeof world>, sale: { id: string }, granted: number) {
    const commit = w.storage.commit.bind(w.storage);
    let lost = false;
    w.storage.commit = async (records) => {
      if (!lost && records.some((r) => r.type === 'effect' && r.task.kind === 'period_paid' && r.doneAtMs !== null)) {
        lost = true;
        throw Error('crash');
      }
      return commit(records);
    };
    await w.webhook('I-1').catch(() => {});
    expect(w.grants).toHaveLength(granted);
    expect(await booked(w, sale, (await w.fact(sale)).version)).toMatchObject({ ok: true });
    const at = w.clock.ms;
    await w.pass(3 * HOUR);
    expect(w.reversals).toEqual([key(sale)]);
    expect(w.entitled.at(-1)).toBe(at);
    await w.pass(DAY);
    expect(w.cancels).toEqual(['I-1']);
    expect(w.grants).toHaveLength(granted);
    expect(await w.sub()).toMatchObject({ status: 'ended', stop: { reason: 'reversed' } });
    expect((await w.sub()).agreement!.sales.at(-1)).toMatchObject({ decision: 'granted', delivered: true });
  }

  it('takes the access back when a first grant is refunded before its answer arrived', async () => {
    const w = world();
    await w.subscribe();
    await refundedBeforeTheRetry(w, w.approve('I-1'), 1);
  });

  it('takes the access back when a renewal grant is refunded before its answer arrived', async () => {
    const w = world();
    await w.live();
    w.clock.ms = w.month(w.start);
    await refundedBeforeTheRetry(w, w.charge('I-1'), 2);
  });

  it('grants nothing when the refund is booked before the app was ever asked', async () => {
    const w = world();
    await w.subscribe();
    const sale = w.approve('I-1');
    const { periodPaid } = w.handlers;
    w.handlers.periodPaid = async () => { throw Error('down'); };
    await w.webhook('I-1').catch(() => {});
    expect(await booked(w, sale, (await w.fact(sale)).version)).toMatchObject({ ok: true });
    w.handlers.periodPaid = periodPaid;
    await w.pass(DAY);
    expect(w.grants).toEqual([]);
    expect(w.entitled).toEqual([]);
    expect(w.cancels).toEqual(['I-1']);
    expect((await w.sub()).agreement!.sales[0]).toMatchObject({ decision: 'refunded', delivered: false });
  });

  it('cancels an abandoned link used much later before it can charge twice', async () => {
    const w = world();
    await w.subscribe();
    await w.pass(4 * HOUR);
    w.clock.ms = Date.parse('2027-02-01T10:00:00Z');
    await w.sweep();
    w.clock.ms += minute;
    w.approve('I-1');
    await w.pass(27 * DAY, DAY);
    expect(w.cancels).toEqual(['I-1']);
  });

  it('tells the app when each period ends', async () => {
    const w = world();
    await w.live();
    w.clock.ms = w.month(w.start);
    w.charge('I-1');
    await w.pass(DAY);
    expect(w.ends).toEqual([w.month(w.start), w.month(w.month(w.start))]);
  });
});

describe('beside a standing-order provider', () => {
  it('sells on both accounts, one live subscription at a time', async () => {
    const s = sumit();
    const w = world();
    const card = fixture();
    const runtime = createPayments<object>({
      app: 'app', storage: s.storage, now: () => s.clock.ms, handlers: s.handlers, refunds: { async reversed() {} },
      subscriptions: { policy, providers: [s.subscriptions, w.source] },
      providers: [{ ...card.provider, account: s.subscriptions.account, openPage: (c) => card.provider.openPage(c, 'monthly') }, w.checkouts],
      subscriptionHandlers: { periodPaid: async () => 'granted', async entitlement() {}, async providerQuiet() {} },
    });
    const buy = (account: typeof paypal, orderId: string) => runtime.subscribe({ account, subjectId: 'buyer', orderId, plan, validForMs: HOUR, page: {} });
    expect(await buy(s.subscriptions.account, 'card')).toMatchObject({ status: 'redirect' });
    expect(await buy(paypal, 'pp')).toEqual({ status: 'order_changed' });
    expect(await runtime.subscribe({ account: paypal, subjectId: 'second', orderId: 'pp2', plan, validForMs: HOUR, page: {} })).toMatchObject({ status: 'redirect' });
    expect((await s.storage.get('subscriber', 'second'))!.subscriptions[0]).toMatchObject({ account: paypal, agreement: { id: 'I-1' } });
  });

  it('refuses a standing order on a manual account and two of them at once', () => {
    const s = sumit();
    const w = world();
    const make = (providers: never[]) => () => createPayments({
      app: 'app', storage: s.storage, handlers: s.handlers, refunds: { async reversed() {} }, subscriptions: { policy, providers }, provider: { openPage: null, observe: null } as never,
      subscriptionHandlers: { periodPaid: async () => 'granted', async entitlement() {}, async providerQuiet() {} },
    });
    expect(make([{ ...s.subscriptions, account: paypal } as never])).toThrow('agreements only');
    expect(make([s.subscriptions as never, { ...s.subscriptions, account: { provider: 'x', merchantAccount: 'y' } } as never])).toThrow('Only one');
    expect(make([w.source as never, w.source as never])).toThrow('Duplicate');
    expect(make([])).toThrow('need a provider');
  });
});
