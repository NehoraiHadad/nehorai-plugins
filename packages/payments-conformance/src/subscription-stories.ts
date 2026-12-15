import assert from 'node:assert/strict';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { DAY, HOUR, MINUTE, everyInterleaving } from './storage-world.js';
import { SubscriptionWorld, purchase, review, key } from './subscription-world.js';
import { checkLedger } from './subscription-check.js';
import { renewalStories } from './renewal-stories.js';
import { february } from './sumit-world.js';
import { stopStories } from './stop-stories.js';
import { type Setup, type Race, scans, orders, paid, live, renewed, settle, click, open, returns, erase } from './subscription-fixture.js';

export function subscriptions(
  target: StorageSuiteTarget,
  { describe, it }: StorageTestApi,
  make = (storage: SubscriptionWorld['storage']) => new SubscriptionWorld(storage)
) {
  function story(name: string, setup: Setup, race: Race, check: Setup) {
    it(
      name,
      async () => {
        await everyInterleaving(async () => {
          const w = make(await target.create());
          await setup(w);
          const parties = race(w);
          return {
            parties,
            killable: [...parties],
            check: async () => {
              await w.recover();
              await check(w);
              await checkLedger(w);
            },
          };
        }, target.sample);
      },
      target.timeoutMs ?? 120_000
    );
  }
  describe(target.name + ' subscription stories', () => {
    story('payment on return', open, returns, paid);
    story(
      'no return',
      open,
      (w) => [
        w.run(w.runDueJob, ['observe', 'payment', 'createOrder', 'periodPaid']),
        w.run(w.runDueJob, ['observe', 'createOrder']),
        w.run(w.runDueJob, ['observe']),
      ],
      paid
    );
    story(
      'two clicks',
      async () => {},
      (w) => [w.run(click, ['get', 'openPage']), w.run(click, ['commit', 'openPage'])],
      async (w) => {
        assert.equal((await w.buyer()).subscriptions.length, 1);
        assert(w.pages <= 1);
      }
    );
    story(
      'decline then success',
      async (w) => {
        await click(w.runtime());
        w.pay({ succeeded: false });
        w.pay();
      },
      returns,
      paid
    );
    story(
      'no saved card',
      async (w) => {
        await click(w.runtime());
        w.pay({ paymentMethodId: null });
      },
      returns,
      async (w) => {
        await paid(w);
        assert.equal(w.creates.length, 0);
        assert(w.alertsFor('order_failed').length);
        w.advance(february);
        await w.drain();
        assert.equal((await w.first()).status, 'ended');
      }
    );
    story(
      'expired page',
      async (w) => {
        await click(w.runtime());
        w.advance(w.nowMs + 3 * HOUR);
        await w.drain();
        assert.equal((await w.first()).endedReason, 'not_paid');
        w.pay();
        w.advance(w.nowMs + DAY);
      },
      returns,
      async (w) => w.held(1, 'late')
    );
    story(
      'wrong first amount',
      async (w) => {
        await click(w.runtime());
        w.pay({ amountMinor: 4901 });
      },
      returns,
      async (w) => {
        await w.held(1, 'wrong_amount');
        assert.equal((await w.first()).endedReason, 'not_paid');
        assert.equal(await w.runtime().resolveHold({ ...review, paymentKey: key(1), action: 'fulfilled' }), false);
        w.advance(w.nowMs + 8 * DAY);
        await w.drain();
        const n = w.observations;
        w.advance(w.nowMs + DAY);
        await w.drain();
        assert(w.observations > n);
        assert.equal((await w.runtime().subscribe({ ...purchase, orderId: 'again' })).status, 'redirect');
        assert(await w.runtime().resolveHold({ ...review, paymentKey: key(1), action: 'refunded' }));
      }
    );
    for (const answer of ['lost', 'not_sent'] as const)
      story(
        'create ' + answer,
        async (w) => {
          await open(w);
          await settle(w.runtime());
          w.createAnswer = answer;
        },
        (w) => [w.run(w.runDueJob, ['createOrder', 'listOrders']), w.run(w.runDueJob, ['dueSubscribers', 'createOrder'])],
        async (w) => {
          w.advance(w.nowMs + 2 * HOUR);
          await w.drain();
          // Losing even a definite refusal before commit leaves no durable proof for a retry.
          if (answer === 'not_sent' && !w.items.length) {
            assert.equal(w.creates.length, 1);
            const attempt = await w.storage.get('attempt', 'app:sub:buyer.1#create1');
            assert.equal(attempt?.state, 'sent');
            assert.equal((await w.first()).order?.state, 'unresolved');
            return;
          }
          assert.equal(w.items.length, 1);
          assert.equal((await w.first()).order?.state, 'exists');
          assert.equal(w.creates.length, answer === 'lost' ? 1 : 2);
          assert.deepEqual(w.creates[0], w.creates.at(-1));
        }
      );
    story(
      'paused before send',
      async (w) => {
        await open(w);
        await settle(w.runtime());
      },
      (w) => [
        w.run(w.runDueJob, ['attempt', 'createOrder']),
        (async function* () {
          w.advance(w.nowMs + 2 * MINUTE);
        })(),
      ],
      async (w) => {
        const a = await w.storage.get('attempt', 'app:sub:buyer.1#create1');
        assert(a);
        assert(w.creates.length <= 1);
        if (w.creates.length) assert(w.sentAt[0] < Number(a.terms.sendBy));
      }
    );
    for (const mode of ['ended', 'again', 'erased'] as const)
      story(
        'late create ' + mode,
        async (w) => {
          w.createAnswer = 'late';
          await w.start();
          if (mode === 'erased') {
            w.tombstone = true;
            await erase(w.runtime());
            await w.drain();
            assert.equal(w.quiet.size, 0);
            await w.recover();
            assert.equal(w.quiet.size, 1);
          }
          w.advance(february);
          await w.drain();
          assert.equal((await w.first()).status, 'ended');
          if (mode === 'again') assert.equal((await w.runtime().subscribe({ ...purchase, orderId: 'again' })).status, 'redirect');
          w.apply(w.delayed[0]);
          w.advance(w.nowMs + DAY);
        },
        orders,
        async (w) => {
          w.advance(w.nowMs + 2 * DAY);
          await w.drain();
          assert.deepEqual(w.cancels, ['1']);
          await w.held(2, 'late');
          assert((await w.buyer()).owed.some((o) => o.kind === 'refund' && o.paymentKey === key(2)));
          assert(await w.runtime().resolveHold({ ...review, paymentKey: key(2), action: 'refunded' }));
        }
      );
    story(
      'two matching items',
      async (w) => {
        await w.start();
        w.apply(w.creates[0], false);
        w.advance(w.nowMs + DAY);
      },
      orders,
      async (w) => {
        assert.equal((await w.first()).order?.state, 'unresolved');
        assert(w.alertsFor('order_unresolved').length);
      }
    );
    story(
      'unexpected item',
      async (w) => {
        await w.start();
        w.apply({ ...w.creates[0], reference: 'app:sub:other.1' }, false);
        w.advance(february);
      },
      scans,
      async (w) => {
        assert(w.alertsFor('order_unexpected').length);
        await renewed(w);
        assert(w.alertsFor('renewal_unattributed').length);
      }
    );
    story(
      'changed price',
      async (w) => {
        w.itemFields = { amountMinor: 1 };
        await live(w);
      },
      scans,
      async (w) => {
        assert((await w.first()).order?.termsMismatch);
        await w.held(2, 'unclear');
      }
    );
    story(
      'absent currency',
      async (w) => {
        w.itemFields = { currency: null };
        await live(w);
      },
      scans,
      renewed
    );
    renewalStories(story);
    stopStories(story);
  });
}

export { SubscriptionWorld };
