import assert from 'node:assert/strict';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { ACCOUNT, HOUR, everyInterleaving } from './storage-world.js';
import { SubscriptionWorld, key, review } from './subscription-world.js';
import { february } from './sumit-world.js';

export function attentionStories(target: StorageSuiteTarget, { describe, it }: StorageTestApi) {
  describe(target.name + ' operator attention', () => {
    it('counts obligations within a subscriber and keeps rows whose payment is missing', async () => {
      const w = new SubscriptionWorld(await target.create());
      await w.start();
      const owner = await w.buyer();
      const api = w.runtime();
      const entry = { kind: 'superseded' as const, reason: 'newer grant', resolution: null };
      const owed = [
        { ...entry, paymentKey: key(1), openedAtMs: 2 },
        { ...entry, paymentKey: key(404), openedAtMs: 1 },
      ];
      assert(await w.storage.commit([{ ...owner, version: owner.version + 1, owed }]));
      const first = await api.openOwed(1);
      assert(first.more);
      assert.equal(first.rows.length, 1);
      const [missing] = first.rows;
      assert.equal(missing.paymentKey, key(404));
      assert.equal(missing.subjectId, owner.id);
      assert.equal(missing.amountMinor, null);
      assert.deepEqual(missing.actions, []);
      assert.deepEqual(await api.resolveOwed(owner.id, key(404), 'superseded', review), { ok: false, reason: 'unavailable' });
      const all = await api.openOwed(2);
      assert.equal(all.more, false);
      assert.deepEqual(all.rows[0], missing);
      assert.equal(all.rows[1].paymentKey, key(1));
      assert.deepEqual(all.rows[1].actions, ['resolveOwed']);
      const resolve = () => api.resolveOwed(owner.id, key(1), 'superseded', review);
      assert.deepEqual(await resolve(), { ok: true });
      assert.deepEqual(await resolve(), { ok: false, reason: 'unavailable' });
      assert.deepEqual(await api.openOwed(1), { rows: [missing], more: false });
    });

    for (const renewal of [false, true])
      for (const wrongCurrency of [false, true]) {
        const reason = wrongCurrency ? 'wrong_currency' : 'wrong_amount';
        it((renewal ? 'renewal' : 'checkout') + ' refuses ' + reason + ' despite a manual override', async () => {
          const w = new SubscriptionWorld(await target.create());
          const runtime = w.runtime();
          const price = wrongCurrency ? { currency: 'USD' } : { amountMinor: 4899 };
          if (renewal) {
            await w.start();
            Object.assign(w.items[0], price);
            w.advance(february);
            Object.assign(w.items[0], { currency: 'ILS', amountMinor: 4900 });
            await w.drain();
          } else {
            await runtime.startCheckout({ account: ACCOUNT, order: w.order('first'), validForMs: HOUR, page: { saveCard: true } });
            w.pay(price);
            await runtime.settle('first.1');
          }
          const paymentKey = key(renewal ? 2 : 1);
          const { rows: [hold] } = await runtime.openHolds(1);
          assert.equal(hold.proven, true);
          assert.deepEqual(await runtime.openHolds(0), { rows: [], more: true });
          assert.equal((await runtime.openHolds(1)).more, false);
          assert.equal(hold.paymentKey, paymentKey);
          assert.equal(hold.order?.id, 'first');
          assert.equal(hold.order.amountMinor, 4900);
          assert.equal(hold.order.currency, 'ILS');
          assert.equal(hold.amountMinor, price.amountMinor ?? 4900);
          assert.equal(hold.currency, price.currency ?? 'ILS');
          assert.equal(hold.subjectId, renewal ? 'buyer' : 'user');
          assert.equal(hold.reason, 'wrong_amount');
          assert(!hold.actions.includes('fulfilled'));
          assert(hold.actions.includes('requestRefund'));
          assert(!('paymentMethodId' in hold || 'evidence' in hold));
          const notice = w.alertsFor('payment_held')[0];
          assert.equal(notice.subjectId, hold.subjectId);
          assert.equal(notice.orderId, hold.order.id);
          assert.equal(notice.orderKind, hold.order.kind);
          const request = { ...review, paymentKey, action: 'fulfilled' as const, period: 1, override: 'period' as const };
          assert.deepEqual(await runtime.resolveHold(request), { ok: false, reason });
          // A pre-upgrade client can still send the retired override.
          if (renewal) assert.deepEqual(await runtime.resolveHold({ ...request, override: 'amount' as never }), { ok: false, reason });
          await w.drain();
          assert.equal(w.fulfilled.size, 0);
          assert.equal(w.grants.length, renewal ? 1 : 0);
          assert.equal((await runtime.openHolds(1)).rows.length, 1);
        });
      }

    it(
      'a blocked period reaches the operator once across crashes and disappears on proof',
      () =>
        everyInterleaving(async () => {
          const w = new SubscriptionWorld(await target.create());
          await w.start();
          w.deferPeriod = 1;
          w.advance(february);
          await w.drain();
          w.deferPeriod = null;
          w.tombstone = true;
          const worker = w.run(
            async (r) => {
              await w.runDueJob(r);
              await w.runDueJob(r);
            },
            ['beforeCommit', 'commit', 'periodPaid', 'alert']
          );
          return {
            parties: [worker],
            killable: [worker],
            check: async () => {
              await w.recover();
              const api = w.runtime();
              const { rows, more } = await api.openOwed(1);
              assert.equal(more, false);
              assert.equal(rows.length, 1);
              const [entry] = rows;
              assert.equal(entry.kind, 'refund');
              assert.equal(entry.reason, 'blocked');
              assert.equal(entry.paymentKey, key(2));
              assert.equal(entry.subjectId, 'buyer');
              assert.equal(entry.order?.id, 'first');
              assert.equal(entry.refundableMinor, 4900);
              assert.deepEqual(entry.actions, ['requestRefund', 'recordExternalRefund']);
              assert.equal([...w.alerts.values()].filter((a) => a.owedKind === 'refund' && a.paymentKey === key(2)).length, 1);
              assert((await w.refund(2, 4900)).ok);
              assert.deepEqual(await api.openOwed(5), { rows: [], more: false });
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );
  });
}
