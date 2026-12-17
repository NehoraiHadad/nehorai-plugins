import assert from 'node:assert/strict';
import { DAY, HOUR } from './storage-world.js';
import { purchase, review, key } from './subscription-world.js';
import { february, march } from './sumit-world.js';
import { type DefineStory, type Setup, orders, scans, paid, renewed, live } from './subscription-fixture.js';

export function renewalStories(story: DefineStory) {
  story(
    'charge at creation',
    async (w) => {
      await w.start();
      w.charge(w.items[0]);
      w.advance(w.nowMs + DAY);
    },
    scans,
    async (w) => w.held(2, 'duplicate')
  );
  story('overlapping scans', live, scans, async (w) => {
    w.advance(february + 8 * DAY);
    await w.drain();
    await renewed(w);
    assert.equal((await w.storage.get('payment', key(2)))?.version, 1);
  });
  story(
    'duplicate renewal',
    async (w) => {
      await live(w);
      w.charge(w.items[0]);
    },
    scans,
    async (w) => {
      assert.equal((await w.first()).periods.length, 2, 'duplicate renewal was admitted');
      await w.held(3, 'duplicate');
    }
  );
  story(
    'unsure then proven',
    async (w) => {
      w.unsureUntil = february + HOUR;
      await live(w);
    },
    scans,
    async (w) => {
      await paid(w);
      w.advance(february + 2 * HOUR);
      await w.drain();
      await renewed(w);
    }
  );
  story(
    'late item id',
    async (w) => {
      w.hideIdUntil = february + 8 * DAY;
      await live(w);
      await w.drain();
      assert(w.alertsFor('renewal_unattributed').length);
      w.advance(w.hideIdUntil);
    },
    scans,
    renewed
  );
  story(
    'older history',
    async (w) => {
      w.policy.endUnpaidAfterDays = 60;
      w.visibleAfter = 46 * DAY;
      await live(w);
      await w.drain();
      w.decline = true;
      w.retryAfter = 30 * DAY;
      w.advance(february + 14 * DAY);
      await w.drain();
      assert.equal(await w.storage.get('payment', key(2)), null);
      w.visibleAfter = 0;
      w.advance(february + 46 * DAY);
    },
    scans,
    async (w) => {
      await renewed(w);
      assert(w.windows.some(([a, b]) => a <= february - 3 * HOUR && b >= february - 3 * HOUR && b < february + 10 * DAY));
    }
  );
  story(
    'dismissed then proven',
    async (w) => {
      w.unsureUntil = february + 9 * DAY;
      await live(w);
      await w.drain();
      w.advance(february + 8 * DAY);
      await w.drain();
      await w.held(2, 'unclear');
      assert((await w.runtime().resolveHold({ ...review, paymentKey: key(2), action: 'dismissed' })).ok);
      w.advance(w.unsureUntil);
    },
    scans,
    async (w) => {
      await w.held(2, 'unclear');
      assert.equal(w.alertsFor('payment_held').length, 2);
    }
  );
  const declined: Setup = async (w) => {
    w.decline = true;
    await live(w);
  };
  story(
    'clean decline beside another checkout',
    async (w) => {
      await w.start();
      await w.runtime().subscribe({ ...purchase, subjectId: 'other', orderId: 'other' });
      w.decline = true;
      w.advance(february);
    },
    scans,
    async (w) => {
      assert.equal((await w.first()).periods.length, 1);
      assert.equal(w.alerts.size, 0);
      assert.equal((await w.storage.get('checkout', 'other.1'))?.closedReason, 'unpaid');
      assert.equal((await w.storage.get('payment', key(2)))?.disposition.status, 'declined');
      assert.equal((await w.runtime().resolveHold({ ...review, paymentKey: key(2), period: 1, override: 'evidence', action: 'fulfilled' })).ok, false);
    }
  );
  story(
    'replacement card',
    async (w) => {
      await w.start();
      w.activeMethodId = '33';
      w.advance(february);
    },
    scans,
    async (w) => {
      await renewed(w);
      const sub = await w.first();
      assert.equal(sub.paymentMethodId, '33');
      assert.equal(sub.order?.terms?.paymentMethodId, '22');
      assert.equal(sub.order?.termsMismatch, false);
      assert.equal(w.alerts.size, 0);
    }
  );
  story(
    'midnight and retry',
    async (w) => {
      await w.start();
      w.advance(february - 10 * HOUR);
      assert(w.entitlement > february);
      w.decline = true;
      w.advance(february);
      await w.drain();
      w.decline = false;
      w.advance(february + DAY);
    },
    scans,
    renewed
  );
  story(
    'retry in March',
    async (w) => {
      w.policy.endUnpaidAfterDays = 40;
      w.retryAfter = 29 * DAY;
      await declined(w);
      await w.drain();
      w.decline = false;
      w.advance(march + DAY);
    },
    scans,
    async (w) => {
      await w.held(3, 'unclear');
      await paid(w);
      assert(w.entitlement < w.nowMs);
    }
  );
  story(
    'unpaid stop',
    async (w) => {
      w.retryAfter = 20 * DAY;
      await declined(w);
      await w.drain();
      w.advance(february + 11 * DAY);
    },
    orders,
    async (w) => {
      w.advance(w.nowMs + 2 * DAY);
      await w.drain();
      assert.equal((await w.first()).endedReason, 'unpaid');
    }
  );
  story(
    'late grant',
    async (w) => {
      w.retryAfter = 5 * DAY;
      await declined(w);
      await w.drain();
      w.decline = false;
      w.advance(february + 5 * DAY);
    },
    scans,
    async (w) => {
      await renewed(w);
      assert((await w.buyer()).owed.some((o) => o.kind === 'late_grant'));
    }
  );
  story(
    'February delivered after March',
    async (w) => {
      await live(w);
      w.deferPeriod = 1;
      await w.runDueJob(w.runtime());
      w.advance(march);
      await w.runDueJob(w.runtime());
      w.deferPeriod = null;
    },
    (w) => [w.run(w.runDueJob, ['dueEffects', 'periodPaid', 'effect']), w.run(w.runDueJob, ['dueEffects'])],
    async (w) => {
      assert(
        (await w.buyer()).owed.some((o) => o.kind === 'superseded' && o.paymentKey === key(2)),
        'missing superseded grant'
      );
    }
  );

  story(
    'old sixth renewal after a new purchase',
    async (w) => {
      await w.start();
      for (let month = 1; month <= 6; month++) {
        if (month === 6) w.deferPeriod = 6;
        w.advance(Date.UTC(2026, month, 15, 8));
        await w.runDueJob(w.runtime());
      }
      assert.equal((await w.first()).periods.length, 7);
      await w.runtime().requestCancel('buyer', 1, 'user', 'stop');
      await w.drain();
      w.advance(Date.UTC(2026, 7, 15, 8));
      await w.drain();
      assert.equal((await w.runtime().subscribe({ ...purchase, orderId: 'second' })).status, 'redirect');
      w.pay({}, 'second.1');
      await w.runtime().settle('second.1');
      w.deferPeriod = null;
    },
    (w) => [w.run(w.runDueJob, ['periodPaid', 'createOrder']), w.run(w.runDueJob, ['dueEffects'])],
    async (w) => {
      assert.equal(w.grants.at(-1)?.sequence, 2);
      assert((await w.buyer()).owed.some((o) => o.kind === 'superseded' && o.paymentKey === key(7)));
    }
  );
}
