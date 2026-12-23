import assert from 'node:assert/strict';
import { providerError, providerOk } from '@nehorai/payments';
import { createPayments, type AgreementRead, type GrantResult, type PaymentsRecord } from '@nehorai/payments/core';
import type { StorageSuiteTarget, StorageTestApi } from './storage.js';
import { DAY, HOUR, MINUTE } from './storage-world.js';

const account = { provider: 'paypal', merchantAccount: 'M' };
const START = Date.parse('2027-01-10T10:00:00Z');
const FEBRUARY = Date.parse('2027-02-10T10:00:00Z');
const MARCH = Date.parse('2027-03-10T10:00:00Z');
const key = (id: string) => `paypal:M:${id}`;

/** A provider that bills by itself, and an app that grants through the real storage. */
async function agreementWorld(target: StorageSuiteTarget) {
  const storage = await target.create();
  const w = {
    now: START,
    grants: [] as string[],
    cancels: 0,
    quiet: 0,
    afterCommit: async (_: readonly PaymentsRecord[]) => {},
    read: {
      id: 'I-1', status: 'approval_pending', statusAtMs: null, reference: 'app:o1.1', cyclesCompleted: null, nextBillingAtMs: null,
      interval: { unit: 'month', count: 1 }, sales: [],
    } as AgreementRead,
  };
  const answers = new Map<string, 'granted' | 'blocked'>();
  const watched = new Proxy(storage, {
    get(object, name) {
      const member = Reflect.get(object, name);
      if (typeof member !== 'function') return member;
      if (name !== 'commit') return member.bind(object);
      return async (records: readonly PaymentsRecord[]) => {
        const written = await object.commit(records);
        if (written) await w.afterCommit(records);
        return written;
      };
    },
  });
  const runtime = createPayments<object>({
    app: 'app',
    storage: watched,
    now: () => w.now,
    providers: [{
      account,
      capabilities: { manualOnly: true, webhookId: 'WH' },
      observe: async () => assert.fail('an agreement page is not observed'),
      openPage: async ({ order: { amountMinor, currency }, page }) =>
        providerOk({ url: 'https://example.test/approve', providerOrderId: 'I-1', amountMinor, currency, expiresAtMs: page.expiresAtMs }),
    }],
    handlers: { fulfil: async () => assert.fail('not a checkout sale'), alert: async () => {} },
    refunds: { reversed: async () => {} },
    subscriptions: {
      policy: { graceDays: 3, endUnpaidAfterDays: 14, requestTimeoutMs: 5000, maxRunMs: 60000 },
      providers: [{
        kind: 'agreement', account, salesEnabled: true,
        provider: {
          readAgreement: async () => providerOk(structuredClone(w.read)),
          cancelAgreement: async () => {
            w.cancels++;
            Object.assign(w.read, { status: 'cancelled', statusAtMs: w.now, nextBillingAtMs: null });
            return providerError('unknown_outcome', 'the answer was lost');
          },
        },
      }],
    },
    subscriptionHandlers: {
      async periodPaid({ key: effect, paymentKey }): Promise<GrantResult> {
        const known = answers.get(effect);
        if (known) return known;
        const answer = (await runtime.canGrant(paymentKey, storage)) ? 'granted' : 'blocked';
        if (answer === 'granted' && !w.grants.includes(paymentKey)) w.grants.push(paymentKey);
        answers.set(effect, answer);
        return answer;
      },
      async entitlement() {},
      async providerQuiet() { w.quiet++; },
    },
  });
  const charge = (id: string, next: number) => {
    w.read.sales.push({ id, atMs: w.now, amountMinor: 500, currency: 'ILS', status: 'completed' });
    Object.assign(w.read, { status: 'active', statusAtMs: w.read.statusAtMs ?? w.now, cyclesCompleted: w.read.sales.length, nextBillingAtMs: next });
  };
  const run = async () => assert.deepEqual((await runtime.runDue({ deadlineMs: w.now + HOUR, limit: 50 })).errors, []);
  const pass = async (ms: number, step = 6 * HOUR) => {
    for (const end = w.now + ms; w.now < end; ) {
      w.now = Math.min(end, w.now + step);
      await run();
    }
  };
  const open = () => runtime.subscribe({
    account, subjectId: 'buyer', orderId: 'o1', validForMs: 3 * HOUR, page: {},
    plan: { planId: 'monthly', amountMinor: 500, currency: 'ILS', item: { name: 'Monthly' }, details: {} },
  });
  const notice = () => runtime.observeReference('app:o1.1', account, 'I-1');
  const refundNotice = (sale: string) =>
    runtime.ingestProviderEvent({ account, id: `paypal:M:E-${sale}`, source: 'webhook', eventType: 'PAYMENT.SALE.REFUNDED', kind: 'refund', captureId: sale });
  const first = async () => (await storage.get('subscriber', 'buyer'))!.subscriptions[0];
  return Object.assign(w, { storage, runtime, charge, pass, open, notice, refundNotice, first });
}

export function agreementStories(target: StorageSuiteTarget, { describe, it }: StorageTestApi) {
  describe(target.name + ' agreements', () => {
    it('follows one from its approval to its last refund', async () => {
      const w = await agreementWorld(target);
      await w.open();
      w.charge('S1', FEBRUARY);
      await Promise.allSettled([w.notice(), w.notice(), w.notice()]);
      await w.pass(HOUR, 10 * MINUTE);
      assert.deepEqual(w.grants, [key('S1')]);
      assert.deepEqual((await w.first()).account, account);

      w.now = FEBRUARY;
      w.charge('S2', MARCH);
      await w.pass(DAY);
      assert.deepEqual(w.grants, [key('S1'), key('S2')]);
      assert.equal((await w.first()).paidEndMs, MARCH);

      const fact = (await w.storage.get('payment', key('S2')))!;
      assert.equal(fact.checkoutId, null);
      const refund = await w.runtime.refunds.recordExternalRefund(key('S2'), {
        factVersion: fact.version, by: 'owner', reference: 'R2', evidence: 'dashboard', amountMinor: 500, currency: 'ILS', effectiveAtMs: w.now,
      });
      assert(refund.ok);
      await w.pass(2 * DAY);
      const sub = await w.first();
      assert.equal(w.cancels, 1);
      assert.equal(sub.status, 'ended');
      assert.notEqual(sub.agreement!.closedAtMs, null);
      await w.runtime.requestErasure('buyer');
      await w.pass(DAY);
      assert.equal(w.quiet, 1);
    }, target.timeoutMs ?? 120000);

    it('stops a grant for evidence stored after the sale was admitted', async () => {
      const w = await agreementWorld(target);
      await w.open();
      w.charge('S1', FEBRUARY);
      let told = false;
      w.afterCommit = async (records) => {
        if (told || !records.some((r) => r.type === 'effect' && r.id === 'period_paid:' + key('S1'))) return;
        told = true;
        await w.refundNotice('S1');
      };
      await w.notice();
      await w.pass(DAY);
      assert(told);
      assert.deepEqual(w.grants, []);
      const { rows } = await w.runtime.openHolds(5);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].paymentKey, key('S1'));
      assert.equal((await w.first()).paidEndMs, null);
    }, target.timeoutMs ?? 120000);
  });
}
