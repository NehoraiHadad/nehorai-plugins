import { it, expect, describe, beforeAll } from 'vitest';
import { InMemoryPaymentsStorage, type EffectTask } from '@nehorai/payments/core';
import { subscriptions } from '../src/subscription-stories.js';
import { SubscriptionWorld } from '../src/subscription-world.js';
import { february } from '../src/sumit-world.js';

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

// A confirmed stop can end the subscription before an earlier payment is judged.
// Should the earlier payment extend an already ended subscription?
describe('confirmation wins the race', () => {
  const w = new SubscriptionWorld(new InMemoryPaymentsStorage());
  beforeAll(async () => {
    await w.start();
    w.advance(february);
    await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
    const sweep = w.run(w.runDueJob, ['getPayment']);
    expect((await sweep.next()).done).toBe(false);
    await w.drain();
    expect((await sweep.next()).done).toBe(true);
  });
  it('accounts for the earlier charge as a refund', async () => {
    await w.held(2, 'late');
    expect((await w.buyer()).owed).toContainEqual(expect.objectContaining({ kind: 'refund', paymentKey: 'sim:test:2' }));
  });
  it.fails('admits the pre-stop charge', async () => {
    expect((await w.first()).periods).toHaveLength(2);
  });
});
