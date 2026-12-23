import { describe, expect, it } from 'vitest';
import {
  chargebackRecordable,
  isSubscriberProblem,
  periodDelivery,
  refundRecordable,
  stopCause,
  stoppedAtMs,
  subscriberProblems,
  type PaymentFact,
  type Reversal,
} from '../src/core/index.js';
import { DAY } from '../src/core/periods.js';
import { providerError } from '../src/types/provider-result.js';
import { setup } from './subscription-runtime-fixture.js';
import { now, row } from './subscriptions-fixture.js';

// Questions every app asks. The answers live here so that no app repeats a rule of the core.
const problems = async (f: ReturnType<typeof setup>) => subscriberProblems(f.storage, await f.subscriber(), f.clock.ms);

describe('subscriber problems', () => {
  it('has nothing to show for a healthy subscriber', async () => {
    const f = setup();
    await f.start();
    expect(await problems(f)).toEqual({ ordersToResolve: [], unexpectedOrderIds: [], failedOrders: [], agreements: [], watch: false });
  });

  it('lists an order nobody explains until a person accounts for it', async () => {
    const f = setup();
    await f.start();
    f.items.push({ ...f.items[0], id: 'x', description: 'someone else' });
    f.clock.ms += DAY;
    await f.sweep();
    expect(await problems(f)).toMatchObject({ unexpectedOrderIds: ['x'], watch: true });
  });

  it('gives exactly the ids that resolveOrder takes', async () => {
    const f = setup();
    await f.start();
    f.items[0].description = 'changed';
    f.clock.ms += DAY;
    await f.sweep();
    const { ordersToResolve } = await problems(f);
    expect(ordersToResolve).toHaveLength(1);
    const [{ sequence, itemIds }] = ordersToResolve;
    expect(await f.runtime.resolveOrder('buyer', sequence, itemIds, { by: 'owner', note: 'closed' })).toBe(true);
    expect((await problems(f)).ordersToResolve).toEqual([]);
  });

  it('offers to send a refused creation again', async () => {
    const f = setup();
    f.provider.createOrder = async () => providerError('invalid_request', 'bad item');
    await f.start();
    const { failedOrders } = await problems(f);
    expect(failedOrders).toMatchObject([{ sequence: 1, operation: 'create', retryable: true, attempt: { error: { kind: 'invalid_request' } } }]);
    expect(await f.runtime.retryOrder('buyer', failedOrders[0].attempt!.id)).toBe(true);
  });

  it('names the alerts that no listing covers', () => {
    const alert = { checkoutId: null, paymentId: null, detail: '' };
    expect(isSubscriberProblem({ ...alert, reason: 'order_failed', subjectId: 'buyer' })).toBe(true);
    expect(isSubscriberProblem({ ...alert, reason: 'listing_incomplete' })).toBe(false);
    expect(isSubscriberProblem({ ...alert, reason: 'payment_held', subjectId: 'buyer' })).toBe(false);
  });
});

describe('a grant, whoever the provider is', () => {
  it('asks the same two questions of a payment the reads already decided', async () => {
    const f = setup();
    await f.start();
    const [key] = f.periods.values();
    const paymentKey = key.slice('period_paid:'.length);
    expect(await f.runtime.confirmCapture(paymentKey)).toBe(true);
    expect(await f.runtime.canGrant(paymentKey, f.storage)).toBe(true);
    expect(await f.runtime.returnReported(paymentKey)).toBe(false);
    expect(await f.runtime.canGrant('sumit:1:none')).toBe(false);
    expect(await periodDelivery(f.storage, paymentKey)).toBe('delivered');
    const { payment } = (await f.storage.get('payment', paymentKey))!;
    const proof = { by: 'owner', reference: 'r', evidence: 'seen', effectiveAtMs: f.clock.ms, amountMinor: payment.amountMinor, currency: payment.currency };
    expect(await f.runtime.refunds.recordExternalRefund(paymentKey, proof)).toMatchObject({ ok: true });
    expect(await f.runtime.confirmCapture(paymentKey)).toBe(false);
    expect(await f.runtime.canGrant(paymentKey)).toBe(false);
    expect(stopCause((await f.subscriber()).subscriptions[0].stop)).toBe('reversed');
  });

  it('grants only a payment that was accepted', async () => {
    const f = setup();
    await f.start();
    const [key] = f.periods.values();
    const paymentKey = key.slice('period_paid:'.length);
    const decided = async (over: Partial<PaymentFact>) => {
      const fact = (await f.storage.get('payment', paymentKey))!;
      await f.storage.commit([{ ...fact, ...over, version: fact.version + 1 }]);
      const answers = [await f.runtime.canGrant(paymentKey), await f.runtime.confirmCapture(paymentKey)];
      expect(answers[0]).toBe(answers[1]);
      return answers[0];
    };
    const hold = { reason: 'wrong_amount' as const, detail: '', heldAtMs: 1 };
    const resolved = (action: 'fulfilled' | 'dismissed') => ({ ...hold, resolution: { action, by: 'owner', note: 'seen', atMs: 2 } });
    expect(await decided({ disposition: { status: 'held', hold: { ...hold, resolution: null } } })).toBe(false);
    expect(await decided({ disposition: { status: 'held', hold: resolved('dismissed') } })).toBe(false);
    expect(await decided({ disposition: { status: 'held', hold: resolved('fulfilled') } })).toBe(true);
    expect(await decided({ succeeded: false, disposition: { status: 'declined' } })).toBe(false);
  });

  it('tells the return page about a payment that went back', async () => {
    const f = setup();
    const { commit } = f.storage;
    let refunded = false;
    // The refund is recorded while the grant is being delivered.
    f.storage.commit = async (writes) => {
      const ok = await commit.call(f.storage, writes);
      const done = writes.find((w) => w.type === 'effect' && w.task.kind === 'period_paid' && w.doneAtMs !== null);
      if (ok && done && !refunded) {
        refunded = true;
        const paymentKey = done.id.slice('period_paid:'.length);
        const { payment } = (await f.storage.get('payment', paymentKey))!;
        const proof = { by: 'owner', reference: 'r', evidence: 'seen', effectiveAtMs: f.clock.ms, amountMinor: payment.amountMinor, currency: payment.currency };
        expect(await f.runtime.refunds.recordExternalRefund(paymentKey, proof)).toMatchObject({ ok: true });
      }
      return ok;
    };
    await f.subscribe();
    f.payments.push(row(now, '1'));
    expect(await f.runtime.settle('first.1')).toMatchObject({ fulfilled: false, state: 'held' });
    expect(refunded).toBe(true);
    expect(await f.runtime.settle('first.1')).toMatchObject({ fulfilled: false, state: 'held' });
  });

  it('knows no delivery of a payment it never saw', async () => {
    expect(await periodDelivery(setup().storage, 'sumit:1:none')).toBe('unknown');
  });
});

it('reads a stop', () => {
  const at = { atMs: 1, reason: 'unpaid' };
  expect(stopCause({ ...at, by: 'system' })).toBe('unpaid');
  expect(stopCause({ ...at, by: 'system', reason: 'late order' })).toBe('late_order');
  expect(stopCause({ ...at, by: 'system', reason: 'order ended' })).toBeNull();
  // A person may type any words.
  expect(stopCause({ ...at, by: 'admin' })).toBeNull();
  expect(stopCause(null)).toBeNull();
  expect(stoppedAtMs({ ...at, by: 'user' })).toBe(1);
  expect(stoppedAtMs({ ...at, by: 'user', withdrawnAtMs: 5 })).toBe(5);
});

it('says what an operator can still record', () => {
  const fact = (over: object) =>
    ({
      payment: { amountMinor: 100 }, disposition: { status: 'fulfilled' },
      succeeded: true, reservedMinor: 0, refundedMinor: 0, disputedMinor: 0, chargedBackMinor: 0, reversalVersion: 0, ...over,
    }) as unknown as PaymentFact;
  const open = [{ kind: 'chargeback', state: 'open' }] as unknown as Reversal[];
  expect(refundRecordable(fact({ refundedMinor: 40 }))).toBe(true);
  expect(refundRecordable(fact({ refundedMinor: 100 }))).toBe(false);
  expect(refundRecordable(fact({ reservedMinor: 1 }))).toBe(false);
  expect(refundRecordable(fact({ succeeded: false }))).toBe(false);
  const contradictory = { status: 'held', hold: { reason: 'unclear' } };
  expect(refundRecordable(fact({ succeeded: false, disposition: contradictory, evidence: { lookup: { shown: 'contradictory' } } }))).toBe(true);
  expect(chargebackRecordable(fact({ disputedMinor: 60 }), [])).toBe(true);
  expect(chargebackRecordable(fact({ disputedMinor: 100 }), [])).toBe(false);
  expect(chargebackRecordable(fact({ disputedMinor: 100 }), open)).toBe(true);
  expect(chargebackRecordable(fact({ succeeded: false }), open)).toBe(false);
});
