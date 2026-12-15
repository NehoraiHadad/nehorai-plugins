import assert from 'node:assert/strict';
import { DAY, HOUR } from './storage-world.js';
import { key } from './subscription-world.js';
import { type DefineStory, stop, orders, scans, live, renewed, click, erase, open, settle } from './subscription-fixture.js';
export function stopStories(story: DefineStory) {
  story(
    'cancel answer lost',
    async (w) => {
      await w.start();
      w.loseCancel = true;
      await stop(w.runtime());
    },
    orders,
    async (w) => {
      w.advance(w.nowMs + 2 * DAY);
      await w.drain();
      assert.equal((await w.first()).order?.state, 'ended');
      assert.deepEqual(w.cancels, ['r1']);
      for (const id of (await w.first()).order!.attemptKeys) assert(['succeeded', 'failed'].includes((await w.storage.get('attempt', id))!.state));
    }
  );
  story(
    'stop cutoff',
    async (w) => {
      await live(w);
      await stop(w.runtime());
      w.charge(w.items[0]);
    },
    scans,
    async (w) => {
      // The earlier charge can lose the race to a terminal read. See the expected failure in subscriptions.test.ts.
      if (w.endedBeforeDecision) {
        await w.held(2, 'late');
        assert((await w.buyer()).owed.some((o) => o.paymentKey === key(2) && o.kind === 'refund'));
      } else await renewed(w);
      await w.held(3, 'late');
      assert((await w.buyer()).owed.some((o) => o.paymentKey === key(3) && o.kind === 'refund'));
    }
  );
  story(
    'customer stopped',
    async (w) => {
      await w.start();
      Object.assign(w.items[0], { status: 'canceled', providerStatus: 13 });
      w.advance(w.nowMs + DAY);
    },
    orders,
    async (w) => {
      assert.equal((await w.first()).stop?.by, 'customer_at_sumit');
      assert.equal(w.creates.length, 1);
    }
  );
  story(
    'erasure races purchase',
    async (w) => {
      w.tombstone = true;
    },
    (w) => [w.run(click, ['get', 'commit', 'openPage']), w.run(erase, ['get', 'commit'])],
    async (w) => {
      await erase(w.runtime());
      await w.recover();
      assert((await w.buyer()).erasedAtMs);
      assert.equal(w.quiet.size, 1);
    }
  );
  story(
    'erasure races activation',
    async (w) => {
      await open(w);
      w.tombstone = true;
    },
    (w) => [w.run(settle, ['observe', 'payment', 'periodPaid']), w.run(erase, ['get', 'commit'])],
    async (w) => {
      await erase(w.runtime());
      await w.recover();
      assert.equal(w.grants.length, 0);
      assert.equal(w.quiet.size, 1);
    }
  );
  for (const before of [true, false])
    story(
      before ? 'deletion job resumes' : 'delivery after erasure',
      async (w) => {
        await live(w);
        w.deferPeriod = 1;
        await w.runDueJob(w.runtime());
        w.deferPeriod = null;
        w.tombstone = true;
        if (!before) await erase(w.runtime());
      },
      (w) => [w.run(w.runDueJob, ['dueEffects', 'periodPaid', 'effect']), w.run(w.runDueJob, ['dueEffects'])],
      async (w) => {
        assert.equal(w.results.get('period_paid:' + key(2)), 'blocked');
        await erase(w.runtime());
        await w.recover();
        w.advance(w.nowMs + 2 * DAY);
        await w.drain();
        assert.equal(w.quiet.size, 1);
      }
    );
  story(
    'incomplete scan',
    async (w) => {
      w.incomplete = true;
      await live(w);
    },
    scans,
    async (w) => {
      for (let i = 1; i <= 4; i++) {
        const scan = (await w.storage.get('scan', 'sim:test'))!;
        assert.equal(scan.nextCheckAtMs, scan.incompleteSinceMs! + i * HOUR);
        w.advance(scan.nextCheckAtMs);
        await w.drain();
      }
      assert.equal(w.alertsFor('listing_incomplete').length, 1);
      w.incomplete = false;
      w.advance(w.nowMs + HOUR);
      await w.drain();
      await renewed(w);
    }
  );
  story(
    'lost commit answer',
    async (w) => {
      await live(w);
      w.loseWrite = true;
    },
    scans,
    async (w) => {
      assert(w.lost);
      await renewed(w);
    }
  );
}
