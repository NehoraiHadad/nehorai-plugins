import { it, expect, describe, beforeAll } from 'vitest';
import { InMemoryPaymentsStorage, type EffectTask } from '@nehorai/payments/core';
import { subscriptions } from '../src/subscription-stories.js';
import { DAY } from '../src/storage-world.js';
import { checkLedger } from '../src/subscription-check.js';
import { SubscriptionWorld, key, purchase } from '../src/subscription-world.js';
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
      w.sumit.cancelOrder = async (id) => {
        const answer = await cancel(id);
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
  it('refunds it once a newer subscription was bought', async () => {
    const w = await ended();
    expect((await w.runtime().subscribe({ ...purchase, orderId: 'second' })).status).toBe('redirect');
    w.advance(february + 2 * DAY);
    await w.drain();
    await w.held(2, 'late');
    expect((await w.buyer()).owed).toContainEqual(expect.objectContaining({ kind: 'refund', paymentKey: key(2) }));
  });
});
