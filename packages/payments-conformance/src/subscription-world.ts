import assert from 'node:assert/strict';
import { providerOk } from '@nehorai/payments';
import { createPayments, type Checkout, type SubscriptionHandlers, type GrantResult, type PaymentsRecord, type Alert } from '@nehorai/payments/core';
import { ACCOUNT, HOUR, MINUTE, type Party } from './storage-world.js';
import { Sumit } from './sumit-world.js';

const policy = { graceDays: 3, endUnpaidAfterDays: 10, requestTimeoutMs: 5000, maxRunMs: 60000 };
export const purchase = {
  subjectId: 'buyer',
  orderId: 'first',
  validForMs: HOUR,
  page: {},
  plan: { planId: 'monthly', amountMinor: 4900, currency: 'ILS', item: { name: 'Monthly' }, details: {} },
};
export const key = (id: number | string) => 'sim:test:' + id;
export const review = { by: 'operator', note: 'checked' };
type Grant = Parameters<SubscriptionHandlers['periodPaid']>[0];
type Runtime = ReturnType<typeof createPayments<{}>>;
export type Job = (runtime: Runtime) => Promise<unknown>;
type Pause = (name: string, writes?: PaymentsRecord[]) => Promise<void>;

export class SubscriptionWorld extends Sumit {
  blockDelivery = false;
  deliveryAnswers = new Map<string, { attempt: number; blocked: boolean }>();
  deliveryCalls: Array<{ paymentKey: string; attempt: number }> = [];
  refusals = new Set<string>();
  closed = new Set<string>();
  provider = this.sumit;
  reversed: import('@nehorai/payments/core').RefundHandlers['reversed'] = async () => {};
  async refund(id: number, amountMinor: number) {
    return this.runtime().refunds.recordExternalRefund(key(id), {
      by: 'operator',
      amountMinor,
      currency: 'ILS',
      reference: 'return-' + id,
      evidence: 'receipt-' + id,
      effectiveAtMs: this.nowMs,
    });
  }
  revoked = new Set<string>();
  grants: (Grant & { erased: boolean })[] = [];
  results = new Map<string, GrantResult>();
  quiet = new Set<string>();
  tombstone = false;
  policy = { ...policy };
  unordered = false;
  pages = 0;
  observations = 0;
  loseWrite = false;
  lost = false;
  deferPeriod: number | null = null;
  entitlement = 0;
  private latest = [0, 0];

  runtime(pause?: Pause) {
    // Each worker has its own view of the same storage and provider.
    const wrap = <T extends object>(object: T): T =>
      new Proxy(object, {
        get: (target, name) => {
          const member = Reflect.get(target, name);
          if (typeof member !== 'function') return member;
          return async (...args: unknown[]) => {
            if (name === 'commit') await pause?.('beforeCommit');
            if (name === 'periodPaid') await pause?.('beforePeriodPaid');
            let value = await member.apply(target, args);
            if (name === 'dueEffects' && this.deferPeriod !== null)
              value = value.filter(
                (e: import('@nehorai/payments/core').Effect) => e.task.kind !== 'period_paid' || e.task.period !== this.deferPeriod
              );
            if (name === 'commit' && value && this.loseWrite && (args[0] as PaymentsRecord[]).some((r) => r.type === 'payment')) {
              this.lost = true;
              this.loseWrite = false;
              throw Error('lost commit answer');
            }
            await pause?.(String(name), name === 'commit' ? (args[0] as PaymentsRecord[]) : undefined);
            return value;
          };
        },
      });
    const handlers: SubscriptionHandlers = {
      periodPaid: async (task) => {
        const previous = this.results.get(task.key);
        if (previous) return previous;
        const last = this.grants.at(-1);
        const older = last && (last.sequence > task.sequence || (last.sequence === task.sequence && last.period > task.period));
        const result = this.tombstone || this.revoked.has(task.paymentKey) ? 'blocked' : older && !this.unordered ? 'superseded' : 'granted';
        if (result === 'granted') this.grants.push({ ...task, erased: this.tombstone });
        this.results.set(task.key, result);
        return result;
      },
      entitlement: async (t) => {
        const [sequence, version] = this.latest;
        if (!this.tombstone && (t.sequence > sequence || (t.sequence === sequence && t.version > version))) {
          this.latest = [t.sequence, t.version];
          this.entitlement = t.entitledUntilMs;
        }
      },
      providerQuiet: async (t) => {
        this.quiet.add(t.key);
      },
    };
    return createPayments<{}>({
      app: 'app',
      now: () => this.nowMs,
      storage: wrap(this.storage),
      provider: wrap({
        openPage: async (c: Checkout, page: { saveCard?: boolean }) => {
          assert(page.saveCard);
          this.pages++;
          return providerOk({
            url: 'https://example.test/pay',
            amountMinor: c.order.amountMinor,
            currency: c.order.currency,
            expiresAtMs: this.nowMs + HOUR,
          });
        },
        observe: async (checkouts: readonly Checkout[]) => {
          this.observations++;
          const listing = new Map(checkouts.map(c => [c.id, this.list(c.id, 'complete')]));
          return async (c: Checkout) => listing.get(c.id)!;
        },
      }),
      subscriptions: { account: ACCOUNT, policy: this.policy, salesEnabled: true, provider: wrap(this.provider) },
      handlers: wrap<import('@nehorai/payments/core').EffectHandlers>({
        close: async (t) => {
          this.closed.add(t.key);
        },
        fulfil: async (t) => {
          await pause?.('beforeFulfil');
          // The app transaction runs without another await, including the saved refusal.
          const { paymentKey, attempt } = t;
          this.deliveryCalls.push({ paymentKey, attempt });
          const previous = this.deliveryAnswers.get(paymentKey);
          if (previous) {
            if (previous.attempt > attempt) return { status: 'blocked', reason: 'older attempt' };
            if (previous.attempt === attempt) return previous.blocked ? { status: 'blocked', reason: 'out of stock' } : undefined;
            if (!previous.blocked) return { status: 'blocked', reason: 'already delivered' };
          }
          this.deliveryAnswers.set(paymentKey, { attempt, blocked: this.blockDelivery });
          if (this.blockDelivery) {
            this.refusals.add(t.key);
            return { status: 'blocked', reason: 'out of stock' };
          }
          this.fulfilled.set(t.key, { orderId: t.order.id, paymentId: t.payment.paymentId });
        },
        alert: async (a) => {
          this.alerts.set(a.key, a);
        },
      }),
      refunds: wrap({ reversed: this.reversed }),
      subscriptionHandlers: wrap(handlers),
    });
  }

  // Resume the actual runtime up to its next selected await. A killed worker never resumes.
  async *run(job: Job, points: string[]): Party {
    let resume: () => void;
    let signal: (done: boolean) => void;
    let next = new Promise<boolean>((resolve) => (signal = resolve));
    const runtime = this.runtime(async (name, writes) => {
      if (!points.includes(name) && !writes?.some((r) => points.includes(r.type))) return;
      return new Promise<void>((resolve) => {
        resume = resolve;
        signal(false);
      });
    });
    let failure: unknown;
    void job(runtime).then(
      () => signal(true),
      (e) => {
        failure = e;
        signal(true);
      }
    );
    while (!(await next)) {
      yield;
      next = new Promise<boolean>((resolve) => (signal = resolve));
      resume!();
    }
    if (failure) throw failure;
  }

  runDueJob: Job = async (runtime) => {
    const { errors } = await runtime.runDue({ deadlineMs: this.nowMs + HOUR, limit: 100 });
    assert.deepEqual(
      errors.filter((e) => e.message !== 'lost commit answer' || !this.lost),
      []
    );
  };

  async drain() {
    for (let i = 0; i < 10; i++) {
      await this.runDueJob(this.runtime());
      const db = this.storage;
      if (
        !(await db.dueSubscribers(this.nowMs, 1)).length &&
        !(await db.duePending(this.nowMs, 1)).length &&
        !(await db.dueEffects(this.nowMs, 100)).some((e) => e.task.kind !== 'period_paid' || e.task.period !== this.deferPeriod)
      )
        return;
    }
    assert.fail('work stays due');
  }
  async recover() {
    this.advance(this.nowMs + 6 * MINUTE);
    await this.drain();
  }
  async start() {
    assert.equal((await this.runtime().subscribe(purchase)).status, 'redirect');
    this.pay();
    await this.runtime().settle('first.1');
    await this.drain();
  }
  async buyer() {
    return (await this.storage.get('subscriber', 'buyer'))!;
  }
  async first() {
    return (await this.buyer()).subscriptions[0];
  }
  alertsFor(reason: Alert['reason']) {
    return [...this.alerts.values()].filter((a) => a.reason === reason);
  }
  async held(id: number, reason: string) {
    const d = (await this.storage.get('payment', key(id)))?.disposition;
    assert.equal(d?.status === 'held' && d.hold.reason, reason);
  }
}
