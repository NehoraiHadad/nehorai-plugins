import assert from 'node:assert/strict';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { ACCOUNT, everyInterleaving, HOUR } from './storage-world.js';
import { SubscriptionWorld, key, review, type Job } from './subscription-world.js';

const pauses = ['beforeCommit', 'commit', 'fulfil', 'close'];
const paymentKey = key(1);
const checkoutId = 'first.1';
const retry: Job = (r) => r.resolveHold({ paymentKey, ...review, action: 'fulfilled' });
const dismiss: Job = (r) => r.resolveHold({ paymentKey, ...review, action: 'dismissed' });

export function deliveryStories(target: StorageSuiteTarget, { describe, it }: StorageTestApi) {
  async function order(amountMinor = 4900) {
    const w = new SubscriptionWorld(await target.create());
    w.blockDelivery = true;
    await w
      .runtime()
      .startCheckout({ account: ACCOUNT, order: w.order('first', { latePayment: 'hold' }), validForMs: HOUR, page: { saveCard: true } });
    w.pay({ amountMinor });
    return w;
  }
  async function checkBlocked(w: SubscriptionWorld) {
    const fact = await w.storage.get('payment', paymentKey);
    assert(fact?.disposition.status === 'held');
    assert.equal(fact.disposition.hold.resolution, null);
    assert.equal(fact.disposition.hold.reason, 'blocked');
    assert.equal(fact.disposition.hold.detail, 'out of stock');
    const alert = w.alertsFor('payment_held').find((a) => a.paymentId === '1' && a.detail === 'out of stock');
    assert.equal(alert?.subjectId, 'user');
    assert.equal(alert.orderId, 'first');
    assert.equal(alert.orderKind, 'pack');
    assert.equal(w.fulfilled.size, 0);
    assert.equal(w.closed.size, 0);
    assert.equal((await w.runtime().settle(checkoutId))?.fulfilled, false);
  }
  describe(target.name + ' delivery', () => {
    it(
      'blocked delivery survives a crash at each commit',
      () =>
        everyInterleaving(async () => {
          const w = await order();
          const worker = w.run((r) => r.settle(checkoutId), pauses);
          return {
            parties: [worker],
            killable: [worker],
            check: async () => {
              await w.recover();
              await checkBlocked(w);
              assert.equal(w.refusals.size, 1);
              const [hold] = await w.runtime().openHolds(1);
              assert(hold.actions.includes('fulfilled'));
              assert.equal(hold.detail, 'out of stock');
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );

    it(
      'a manual retry can block again before the operator dismisses it',
      () =>
        everyInterleaving(async () => {
          const w = await order();
          w.pay({customerId:'different'});
          await w.runtime().settle(checkoutId);
          const worker = w.run(async (r) => {
            await retry(r);
            await w.runDueJob(r);
          }, pauses);
          return {
            parties: [worker],
            killable: [worker],
            check: async () => {
              if (!(await w.storage.get('effect', 'fulfil:' + paymentKey))) await retry(w.runtime());
              await w.recover();
              await checkBlocked(w);
              await dismiss(w.runtime());
              await w.drain();
              assert.deepEqual([...w.closed], ['close:' + checkoutId]);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );

    it(
      'a stale delivery cannot reopen a refunded hold',
      () =>
        everyInterleaving(async () => {
          const w = await order();
          const stale = w.run((r) => r.settle(checkoutId), ['fulfil']);
          assert.equal((await stale.next()).done, false);
          await w.recover();
          await checkBlocked(w);
          const proof = { by: 'admin', amountMinor: 4900, currency: 'ILS', reference: 'return', evidence: 'receipt', effectiveAtMs: w.nowMs };
          const refund: Job = async (r) => {
            assert.equal((await r.refunds.recordExternalRefund(paymentKey, proof))?.state, 'proven');
            await w.runDueJob(r);
          };
          const worker = w.run(refund, pauses);
          return {
            parties: [worker, stale],
            killable: [worker, stale],
            check: async () => {
              await refund(w.runtime());
              await w.recover();
              assert.equal((await w.storage.openHolds(2)).length, 0, 'reopened refunded hold');
              const d = (await w.storage.get('payment', paymentKey))!.disposition;
              assert(d.status === 'held' && d.hold.resolution?.action === 'refunded');
              assert.deepEqual([...w.closed], ['close:' + checkoutId]);
              assert.equal(w.fulfilled.size, 0);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );

    it(
      'two held payments resolve to one close',
      () =>
        everyInterleaving(async () => {
          const w = await order(4899);
          w.pay({ amountMinor: 4899 });
          await w.runtime().settle(checkoutId);
          const second: Job = (r) => r.resolveHold({ paymentKey: key(2), ...review, action: 'dismissed' });
          const parties = [w.run(dismiss, pauses), w.run(second, pauses)];
          return {
            parties,
            killable: [...parties],
            check: async () => {
              if ((await w.storage.openHolds(2)).length) assert.equal(await w.storage.get('effect', 'close:' + checkoutId), null);
              await dismiss(w.runtime());
              await second(w.runtime());
              await w.recover();
              assert.deepEqual([...w.closed], ['close:' + checkoutId]);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );
  });
}
