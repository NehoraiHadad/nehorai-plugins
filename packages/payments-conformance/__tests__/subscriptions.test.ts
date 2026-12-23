import { it, expect, describe, beforeAll } from 'vitest';
import { providerError } from '@nehorai/payments';
import { InMemoryPaymentsStorage, type EffectTask } from '@nehorai/payments/core';
import { subscriptions } from '../src/subscription-stories.js';
import { DAY, HOUR, MINUTE } from '../src/storage-world.js';
import { checkLedger } from '../src/subscription-check.js';
import { SubscriptionWorld, key, purchase, review } from '../src/subscription-world.js';
import { february, march } from '../src/sumit-world.js';

// @ts-expect-error An unhandled task cannot enter the outbox.
const unknown: EffectTask = { kind: 'unknown' };
void unknown;

function broken(name: string, change: (w: SubscriptionWorld) => void) {
  let run: (() => Promise<void>) | undefined;
  subscriptions(
    { name: 'broken', create: () => new InMemoryPaymentsStorage() },
    {
      describe: (_, fn) => fn(),
      it: (title, fn) => {
        if (title === name) run = fn;
      },
    },
    (storage) => {
      const w = new SubscriptionWorld(storage);
      change(w);
      return w;
    }
  );
  if (!run) throw Error('missing story ' + name);
  return run();
}
it('catches grants without an order check', async () => {
  await expect(
    broken('February delivered after March', (w) => {
      w.unordered = true;
    })
  ).rejects.toThrow('missing superseded grant');
});
it('catches a forgotten watch', async () => {
  await expect(
    broken('two matching items', (w) => {
      const commit = w.storage.commit.bind(w.storage);
      w.storage.commit = (records) =>
        commit(
          records.map((r) => {
            if (r.type === 'subscriber' && r.subscriptions[0]?.order?.state === 'unresolved') {
              const copy = structuredClone(r);
              copy.subscriptions[0].order!.nextReadAtMs = null;
              return copy;
            }
            return r;
          })
        );
    })
  ).rejects.toThrow('missing order watch');
});
it('catches a second admission to a paid period', async () => {
  await expect(
    broken('duplicate renewal', (w) => {
      const commit = w.storage.commit.bind(w.storage);
      w.storage.commit = (records) =>
        commit(
          records.map((r) => {
            if (r.type === 'subscriber' && r.subscriptions[0]?.periods.length === 2) {
              const copy = structuredClone(r);
              copy.subscriptions[0].periods.push(copy.subscriptions[0].periods[1]);
              return copy;
            }
            return r;
          })
        );
    })
  ).rejects.toThrow('duplicate renewal was admitted');
});
it('catches billing that continues after a lost cancellation answer', async () => {
  await expect(
    broken('cancel answer lost', (w) => {
      const cancel = w.sumit.cancelOrder;
      w.sumit.cancelOrder = async (id, customerId) => {
        const answer = await cancel(id, customerId);
        w.items[0].status = 'active';
        w.items[0].providerStatus = 0;
        return answer;
      };
    })
  ).rejects.toThrow(/exists|unwatched/);
});

describe('a charge before the stop, judged after the subscription ended', () => {
  async function ended() {
    const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
    await w.start();
    w.visibleAfter = DAY;
    w.advance(february);
    await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
    await w.drain();
    expect((await w.first()).status).toBe('ended');
    return w;
  }
  it('gives the customer the month they paid for, then ends', async () => {
    const w = await ended();
    w.advance(february + 2 * DAY);
    await w.drain();
    expect(await w.first()).toMatchObject({ status: 'live', endedReason: null });
    expect((await w.first()).periods).toHaveLength(2);
    expect(w.entitlement).toBeGreaterThan(february);
    await checkLedger(w);
    w.advance(march);
    await w.drain();
    expect(await w.first()).toMatchObject({ status: 'ended', endedReason: 'stopped' });
    expect(w.items[0].status).toBe('canceled');
    await checkLedger(w);
  });
  it('refunds it once a newer subscription was bought, and a person cannot also grant it', async () => {
    const w = await ended();
    expect((await w.runtime().subscribe({ ...purchase, orderId: 'second' })).status).toBe('redirect');
    w.pay({}, 'second.1');
    await w.runtime().settle('second.1');
    w.advance(february + 2 * DAY);
    await w.drain();
    await w.held(2, 'late');
    expect((await w.buyer()).owed).toContainEqual(expect.objectContaining({ kind: 'refund', paymentKey: key(2) }));
    expect((await w.runtime().resolveHold({ ...review, paymentKey: key(2), period: 1, override: 'evidence', action: 'fulfilled' })).ok).toBe(false);
    await checkLedger(w);
  });
  it('still gives the month after a second checkout was abandoned, and sells no second subscription meanwhile', async () => {
    const w = await ended();
    await w.runtime().subscribe({ ...purchase, orderId: 'second' });
    w.advance(february + 3 * HOUR);
    await w.drain();
    expect((await w.buyer()).subscriptions[1].endedReason).toBe('not_paid');
    w.advance(february + 2 * DAY);
    await w.drain();
    expect((await w.first()).periods).toHaveLength(2);
    expect((await w.runtime().subscribe({ ...purchase, orderId: 'third' })).status).toBe('already_subscribed');
    await checkLedger(w);
  });
  it('waits for an open second checkout before judging the charge', async () => {
    const w = await ended();
    w.advance(february + 2 * DAY - 10 * MINUTE);
    await w.runtime().subscribe({ ...purchase, orderId: 'second' });
    w.advance(february + 2 * DAY);
    await w.drain();
    expect((await w.buyer()).subscriptions[1].status).toBe('awaiting_first_payment');
    expect(await w.storage.get('payment', key(2))).toBeNull();
    w.advance(february + 2 * DAY + 5 * HOUR);
    await w.drain();
    expect((await w.first()).periods).toHaveLength(2);
    await checkLedger(w);
  });
  it('asks a person about a charge that could not be read for a week, and again once it can', async () => {
    const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
    await w.start();
    const read = w.sumit.getPayment;
    w.sumit.getPayment = async () => providerError('unavailable', 'timeout');
    w.advance(february);
    await w.drain();
    expect(await w.storage.get('payment', key(2))).toBeNull();
    w.advance(february + 8 * DAY);
    await w.drain();
    await w.held(2, 'unclear');
    expect(w.alertsFor('payment_held')).toHaveLength(1);
    w.sumit.getPayment = read;
    w.advance(february + 10 * DAY);
    await w.drain();
    expect(w.alertsFor('payment_held')).toHaveLength(2);
    await checkLedger(w);
  });
  it('keeps the stop when a known order was ambiguous for a while', async () => {
    const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
    await w.start();
    w.visibleAfter = 3 * DAY;
    w.advance(february);
    await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
    w.apply(w.creates[0], false);
    await w.drain();
    expect((await w.first()).order?.state).toBe('unresolved');
    w.items.pop();
    w.advance(february + 2 * DAY);
    await w.drain();
    w.advance(february + 5 * DAY);
    await w.drain();
    expect((await w.first()).periods).toHaveLength(2);
    await checkLedger(w);
  });
  it.each([true, false])('refunds an order found after the paid time (a worker saw the end: %s)', async (sawEnd) => {
    const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
    w.createAnswer = 'late';
    await w.start();
    w.advance(february - 9 * HOUR);
    if (sawEnd) await w.drain();
    w.visibleAfter = DAY;
    w.apply(w.delayed[0]);
    w.advance(february);
    Object.assign(w.items[0], { status: 'canceled', providerStatus: 13, canceledBy: 'customer' });
    await w.drain();
    w.advance(february + 2 * DAY);
    await w.drain();
    await w.held(2, 'late');
    expect((await w.first()).periods).toHaveLength(1);
    await checkLedger(w);
  });
  it('refunds the charge of an order found after the end, even when the stop came after the charge', async () => {
    const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
    w.createAnswer = 'late';
    await w.start();
    w.visibleAfter = DAY;
    w.apply(w.delayed[0]);
    w.advance(february);
    await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
    expect((await w.first()).status).toBe('ended');
    w.advance(february + 2 * DAY);
    await w.drain();
    await w.held(2, 'late');
    expect((await w.first()).periods).toHaveLength(1);
    w.advance(february + 4 * DAY);
    await w.drain();
    await checkLedger(w);
  });
});

it('keeps February paid and renews once in March after replacing the order', async () => {
  const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
  await w.start();
  w.advance(february);
  await w.drain();
  await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
  w.activeMethodId = '33';
  expect(await w.runtime().requestResume('buyer', 1)).toBe(true);
  await w.drain();
  expect(w.creates[1]).toMatchObject({ dateStart: '2026-03-15', paymentMethodId: '33' });
  expect(w.made).toHaveLength(2);
  w.advance(march);
  await w.drain();
  expect(w.made).toHaveLength(3);
  expect((await w.first()).periods).toHaveLength(3);
  await checkLedger(w);
});
