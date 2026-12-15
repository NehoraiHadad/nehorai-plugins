import assert from 'node:assert/strict';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { everyInterleaving, DAY, HOUR } from './storage-world.js';
import { SubscriptionWorld, key, review, purchase } from './subscription-world.js';
import { february } from './sumit-world.js';

const commits = ['beforeCommit', 'commit'];
const money = { by: 'operator', currency: 'ILS', reference: 'credit', evidence: 'receipt', amountMinor: 4900, effectiveAtMs: february };

export function refundBoundaries(target: StorageSuiteTarget, { describe, it }: StorageTestApi) {
  describe(target.name + ' refund boundaries', () => {
    it(
      'proof before activation survives a killed return worker',
      () =>
        everyInterleaving(async () => {
          const w = new SubscriptionWorld(await target.create());
          await w.runtime().subscribe(purchase);
          w.pay();
          const returning = w.run((r) => r.settle('first.1'), ['payment']);
          assert.equal((await returning.next()).done, false);
          const refund = w.run((r) => r.refunds!.recordExternalRefund(key(1), { ...money, effectiveAtMs: w.nowMs }), commits);
          return {
            parties: [refund],
            killable: [refund],
            check: async () => {
              assert(await w.runtime().refunds!.recordExternalRefund(key(1), { ...money, effectiveAtMs: w.nowMs }));
              await w.recover();
              assert.equal((await w.first()).endedReason, 'reversed');
              assert.equal(w.creates.length, 0);
              assert.equal(w.grants.length, 0);
              assert.equal((await w.storage.get('payment', key(1)))!.refundedMinor, 4900);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );

    it(
      'a reservation prevents admission and dismissal of a held renewal',
      () =>
        everyInterleaving(async () => {
          const w = new SubscriptionWorld(await target.create());
          await w.start();
          w.items[0].amountMinor = 4901;
          w.advance(february);
          w.items[0].amountMinor = 4900;
          await w.drain();
          await w.held(2, 'wrong_amount');
          const paymentKey = key(2);
          const api = w.runtime().refunds!;
          const r = (await api.requestRefund({ paymentKey, requestId: 'a', reason: 'return', by: 'admin', amountMinor: 1, currency: 'ILS' }))!;
          assert(await api.claimRefund(r.id, 'staff'));
          const proof = { ...money, amountMinor: 1 };
          const parties = [
            w.run((x) => x.refunds!.recordProof(r.id, 'proven', proof), commits),
            w.run(
              async (x) => {
                assert.equal(await x.resolveHold({ ...review, paymentKey, action: 'fulfilled', period: 1, override: 'amount' }), false);
                assert.equal(await x.resolveHold({ ...review, paymentKey, action: 'dismissed' }), false);
              },
              ['get']
            ),
          ];
          return {
            parties,
            killable: [...parties],
            check: async () => {
              assert(await api.recordProof(r.id, 'proven', proof));
              assert.equal((await w.storage.openHolds(5)).length, 1);
              assert(await api.recordExternalRefund(paymentKey, { ...money, reference: 'rest' }));
              assert.equal((await w.storage.openHolds(5)).length, 0);
              assert.equal((await w.first()).periods.length, 1);
              assert.equal((await w.first()).stop, null);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );

    it(
      'a blocked grant finishing after erasure cannot reopen returned money',
      () =>
        everyInterleaving(async () => {
          const w = new SubscriptionWorld(await target.create());
          await w.start();
          w.deferPeriod = 1;
          w.advance(february);
          await w.drain();
          w.deferPeriod = null;
          w.tombstone = true;
          const grant = w.run(w.runDueJob, ['periodPaid', 'beforeCommit', 'commit']);
          const refund = w.run(
            async (r) => {
              await r.requestErasure('buyer');
              await r.refunds!.recordExternalRefund(key(2), money);
            },
            ['subscriber', 'reversal']
          );
          return {
            parties: [grant, refund],
            killable: [grant, refund],
            check: async () => {
              if ((await w.buyer()).erasedAtMs === null) await w.runtime().requestErasure('buyer');
              assert(await w.runtime().refunds!.recordExternalRefund(key(2), money));
              await w.recover();
              w.advance(w.nowMs + DAY + HOUR);
              await w.drain();
              assert.equal(w.quiet.size, 1);
              assert.equal(w.grants.length, 1);
              assert(!(await w.buyer()).owed.some((o) => o.kind === 'refund' && !o.resolution));
              assert.equal((await w.storage.dueReversals(w.nowMs, 5)).length, 0);
              assert(w.alertsFor('reversal_due').length);
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );
  });
}
