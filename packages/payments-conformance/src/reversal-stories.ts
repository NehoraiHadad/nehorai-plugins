import assert from 'node:assert/strict';
import { refundableBalance, type RefundHandlers } from '@nehorai/payments/core';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { DAY, HOUR, everyInterleaving, type Party } from './storage-world.js';
import { SubscriptionWorld, key, type Job } from './subscription-world.js';
import { february, january } from './sumit-world.js';

const request = (requestId: string, amountMinor = 4900) => ({
  paymentKey: key(1),
  requestId,
  amountMinor,
  currency: 'ILS',
  by: 'operator',
  reason: 'return',
});
const proof = (reference: string, amountMinor = 4900) => ({
  by: 'operator',
  reference,
  amountMinor,
  currency: 'ILS',
  evidence: 'case-' + reference,
  effectiveAtMs: january,
});
const commits = ['beforeCommit', 'commit'];

export class ReversalWorld extends SubscriptionWorld {
  returned = new Map<string, number>();
  recovered = new Map<string, number>();
  deliveries = new Set<string>();
  grantsAtRecovery: number | null = null;
  override reversed: RefundHandlers['reversed'] = async (task) => {
    if (this.deliveries.has(task.key)) return;
    this.deliveries.add(task.key);
    const amount = Math.max(this.recovered.get(task.paymentKey) ?? 0, task.cumulativeMinor);
    this.recovered.set(task.paymentKey, amount);
    if (amount >= task.originalMinor) {
      this.revoked.add(task.paymentKey);
      this.grantsAtRecovery ??= this.grants.length;
    }
  };
  async check() {
    await this.recover();
    let versions = 0;
    const references = new Set<string>();
    for (const { payment } of this.made) {
      const fact = (await this.storage.get('payment', key(payment.paymentId)))!;
      const rows = await this.storage.reversalsForPayment(fact.id);
      let reserved = 0,
        refunded = 0,
        disputed = 0,
        lost = 0;
      for (const r of rows) {
        const pending = ['requested', 'sent', 'unknown'].includes(r.state);
        if (pending) reserved += r.amountMinor;
        if (r.state === 'open') disputed += r.amountMinor;
        if (r.state === 'lost') lost += r.proof!.amountMinor;
        if (r.state === 'proven') {
          refunded += r.proof!.amountMinor;
          assert(!references.has(r.proof!.reference), 'reused evidence');
          references.add(r.proof!.reference);
          assert.equal(this.returned.get(r.proof!.reference), r.proof!.amountMinor, 'unproven refund');
        }
        const proved = r.state === 'proven' || r.state === 'lost';
        assert.equal(r.nextCheckAtMs !== null, pending || r.state === 'open' || (proved && !r.creditNote));
        if (proved) assert(this.deliveries.has('reversed:' + r.id), 'missing recovery');
      }
      assert.equal(fact.reservedMinor, reserved, 'missing reservation');
      assert.equal(fact.disputedMinor, disputed);
      assert.equal(fact.refundedMinor, refunded);
      assert.equal(fact.chargedBackMinor, lost);
      assert.equal(this.recovered.get(fact.id) ?? 0, refunded + lost);
      versions += fact.reversalVersion;
    }
    assert.equal(this.deliveries.size, versions);
    assert.equal(this.returned.size, references.size, 'lost refund');
    if (this.grantsAtRecovery !== null) assert.equal(this.grants.length, this.grantsAtRecovery, 'stale grant');
  }
}

export function reversalStories(
  target: StorageSuiteTarget,
  { describe, it }: StorageTestApi,
  make = (db: ReversalWorld['storage']) => new ReversalWorld(db)
) {
  type Check = (w: ReversalWorld) => Promise<void>;
  function story(name: string, run: (w: ReversalWorld) => Promise<Party[]>, check: Check) {
    it(
      name,
      () =>
        everyInterleaving(async () => {
          const w = make(await target.create());
          await w.start();
          const parties = await run(w);
          return {
            parties,
            killable: [...parties],
            check: async () => {
              await check(w);
              await w.check();
            },
          };
        }, target.sample),
      target.timeoutMs ?? 120000
    );
  }
  describe(target.name + ' reversals', () => {
    story(
      'two reservations for the last balance',
      async (w) => ['a', 'b'].map((id) => w.run((r) => r.refunds.requestRefund(request(id, 3000)), commits)),
      async (w) => {
        const api = w.runtime().refunds;
        await api.requestRefund(request('a', 3000));
        await api.requestRefund(request('b', 3000));
        assert.equal((await w.storage.reversalsForPayment(key(1))).length, 1, 'missing reservation');
        assert.equal(refundableBalance((await w.storage.get('payment', key(1)))!), 1900);
      }
    );
    story(
      'one permission even after losing the claim or the proof',
      async (w) => {
        const result = await w.runtime().refunds.requestRefund(request('a'));
        assert(result.ok);
        const r = result.reversal;
        const act: Job = async (runtime) => {
          const api = runtime.refunds;
          if (!(await api.claimRefund(r.id, 'staff')).ok) return;
          assert.equal(w.returned.size, 0, 'second send');
          w.returned.set('money', 4900);
          await api.recordProof(r.id, 'proven', proof('money'));
        };
        return [w.run(act, commits), w.run(act, commits)];
      },
      async (w) => {
        const api = w.runtime().refunds;
        w.advance(w.nowMs + 2 * HOUR);
        await w.drain();
        const [r] = await w.storage.reversalsForPayment(key(1));
        if (w.returned.size) assert((await api.recordProof(r.id, 'proven', proof('money'))).ok);
        else if (r.state === 'unknown') {
          assert.equal((await api.claimRefund(r.id, 'staff')).ok, false);
          assert.equal(refundableBalance((await w.storage.get('payment', key(1)))!), 0);
          assert((await api.recordProof(r.id, 'failed', proof('investigation'))).ok);
        } else assert.equal(r.state, 'requested');
      }
    );
    story(
      'withdrawal racing dispatch',
      async (w) => {
        const result = await w.runtime().refunds.requestRefund(request('a'));
        assert(result.ok);
        const r = result.reversal;
        return [w.run((x) => x.refunds.claimRefund(r.id, 'one'), commits), w.run((x) => x.refunds.withdrawRefund(r.id, 'two'), commits)];
      },
      async (w) => {
        const [r] = await w.storage.reversalsForPayment(key(1));
        assert(!(r.claimed && r.withdrawn));
        if (r.claimed) assert.equal((await w.runtime().refunds.withdrawRefund(r.id, 'staff')).ok, false);
      }
    );
    story(
      'two operators present the same evidence',
      async (w) => {
        const api = w.runtime().refunds;
        w.returned.set('one', 1000);
        const jobs: Party[] = [];
        for (const name of ['a', 'b']) {
          const result = await api.requestRefund(request(name, 1000));
          assert(result.ok);
          const r = result.reversal;
          assert((await api.claimRefund(r.id, name)).ok);
          jobs.push(w.run((x) => x.refunds.recordProof(r.id, 'proven', proof('one', 1000)), commits));
        }
        return jobs;
      },
      async (w) => {
        const rows = await w.storage.reversalsForPayment(key(1));
        for (const r of rows) await w.runtime().refunds.recordProof(r.id, 'proven', proof('one', 1000));
        const found = await w.storage.reversalsForPayment(key(1));
        assert.equal(found.filter((r) => r.state === 'proven').length, 1, 'reused evidence');
      }
    );
    story(
      'dispute blocks a claim and closes once',
      async (w) => {
        const api = w.runtime().refunds;
        const result = await api.requestRefund(request('a'));
        assert(result.ok);
        const r = result.reversal;
        await api.recordChargeback(key(1), 'open', proof('case'));
        assert.equal((await api.claimRefund(r.id, 'staff')).ok, false);
        return (['won', 'lost'] as const).map((state) => w.run((x) => x.refunds.recordChargeback(key(1), state, proof('case')), commits));
      },
      async (w) => {
        const api = w.runtime().refunds;
        await api.recordChargeback(key(1), 'lost', proof('case'));
        const [dispute] = (await w.storage.reversalsForPayment(key(1))).filter((r) => r.kind === 'chargeback');
        assert(['won', 'lost'].includes(dispute.state));
        assert.equal((await api.recordChargeback(key(1), 'open', proof('case'))).ok, false);
      }
    );
    story(
      'partial returns and the same credit document',
      async (w) => {
        const jobs: Party[] = [];
        for (const reference of ['a', 'b']) {
          w.returned.set(reference, 2000);
          const result = await w.runtime().refunds.recordExternalRefund(key(1), proof(reference, 2000));
          assert(result.ok);
          const r = result.reversal;
          jobs.push(w.run((x) => x.refunds.recordCreditNote(r.id, { decision: 'issued', documentId: 'doc', by: 'staff' }), commits));
        }
        return jobs;
      },
      async (w) => {
        const rows = await w.storage.reversalsForPayment(key(1));
        for (const r of rows) await w.runtime().refunds.recordCreditNote(r.id, { decision: 'issued', documentId: 'doc', by: 'staff' });
        const due = await w.storage.dueReversals(w.nowMs + DAY, 2);
        assert.equal(due.length, 1);
        assert.equal((await w.first()).stop, null);
        assert.equal((await w.first()).periods[0].reversedAtMs, undefined);
      }
    );
    story(
      'refund and reversal delivery across every commit',
      async (w) => {
        w.returned.set('one', 4900);
        return [
          w.run(
            async (x) => {
              await x.refunds.recordExternalRefund(key(1), proof('one'));
              await w.runDueJob(x);
            },
            [...commits, 'reversed']
          ),
        ];
      },
      async (w) => {
        assert((await w.runtime().refunds.recordExternalRefund(key(1), proof('one'))).ok);
        await w.recover();
        assert.equal(w.entitlement, (await w.first()).periods[0].reversedAtMs);
        if ((await w.first()).order?.state === 'exists') {
          // A worker died holding the cancel attempt. The active read schedules tomorrow's retry.
          assert.equal((await w.first()).order?.retryAtMs, w.nowMs + DAY);
          w.advance(w.nowMs + DAY);
          await w.drain();
        }
        assert.equal((await w.first()).order?.state, 'ended');
        assert.equal(w.cancels.length, 1);
      }
    );
    story(
      'a stale period grant after reversal',
      async (w) => {
        w.advance(february);
        w.deferPeriod = 1;
        await w.drain();
        w.deferPeriod = null;
        const reverse: Job = async (x) => {
          await x.refunds.recordExternalRefund(key(2), proof('later'));
          await w.runDueJob(x);
        };
        return [w.run(w.runDueJob, ['beforePeriodPaid', 'periodPaid']), w.run(reverse, ['reversal', 'reversed'])];
      },
      async (w) => {
        assert((await w.runtime().refunds.recordExternalRefund(key(2), proof('later'))).ok);
        await w.recover();
        assert.equal(w.recovered.get(key(2)), 4900);
        assert(!(await w.buyer()).owed.some((o) => o.kind === 'refund' && !o.resolution));
        w.returned.set('later', 4900);
      }
    );
    story(
      'an old refund preserves the newer paid period',
      async (w) => {
        w.advance(february);
        await w.drain();
        w.returned.set('old', 4900);
        return [w.run((x) => x.refunds.recordExternalRefund(key(1), proof('old')), commits)];
      },
      async (w) => {
        await w.runtime().refunds.recordExternalRefund(key(1), proof('old'));
        const sub = await w.first();
        assert.equal(sub.status, 'live');
        assert.equal(sub.stop, null);
        assert(sub.entitledUntilMs! > february);
      }
    );
  });
}
