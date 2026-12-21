import { expect } from 'vitest';
import { createPayments, type GrantResult, type RecurringItem, type RenewalRow, type SubscriptionProvider } from '../src/core/index.js';
import { providerOk, providerError } from '../src/types/provider-result.js';
import { account, fixture } from './runtime-fixture.js';
import { now, policy, input, item, row } from './subscriptions-fixture.js';
import { HOUR } from '../src/core/periods.js';

export function setup(recovery = true) {
  const f = fixture();
  const { clock, storage, payments, handlers } = f;
  clock.ms = now;
  const rows: RenewalRow[] = [];
  const items: RecurringItem[] = [];
  const calls: string[] = [];
  const grants = new Set<string>();
  const quiet = new Set<string>();
  const entitlements: Array<number | null> = [];
  const delivered = new Map<string, GrantResult>();
  const state = { erased: false, last: -1, saveCard: false };
  const provider: SubscriptionProvider = {
    activePaymentMethod: async () => providerOk('current'),
    async createOrder(terms) {
      calls.push(terms.reference);
      const id = items.length ? 'r' + items.length : 'r';
      items.push({ ...item, id, description: terms.reference });
      return providerOk({ recurringItemId: id });
    },
    async cancelOrder(id, customerId) {
      expect(customerId).toBe('c');
      calls.push('cancel:' + id);
      Object.assign(
        items.find((i) => i.id === id)!,
        { status: 'canceled', providerStatus: 9 }
      );
      return providerError('unknown_outcome', 'lost');
    },
    async listOrders() {
      return providerOk([...items]);
    },
    async listPayments(from, through) {
      return providerOk({
        items: rows.filter((r) => {
          const t = Date.parse(r.payment.date!);
          return t >= from && t <= through;
        }),
        complete: true,
      });
    },
    async getPayment(pending) {
      const id = pending.seen.payment.paymentId;
      return providerOk(rows.find((r) => r.payment.paymentId === id)!);
    },
  };
  const subscriptions = { policy, provider, account, salesEnabled: true };
  const runtime = createPayments({
    app: 'app',
    ...(recovery ? {refunds: { async reversed() {} }} : {}),
    storage,
    handlers,
    now: () => clock.ms,
    subscriptions,
    provider: {
      observe: f.provider.observe,
      async openPage(c, page: { saveCard?: boolean }) {
        state.saveCard = !!page.saveCard;
        return f.provider.openPage(c, 'monthly');
      },
    },
    subscriptionHandlers: {
      async periodPaid({ key, sequence, period }) {
        if (delivered.has(key)) return delivered.get(key)!;
        const index = sequence * 100 + period;
        const result = state.erased ? 'blocked' : index < state.last ? 'superseded' : 'granted';
        if (result === 'granted') {
          grants.add(key);
          state.last = index;
        }
        delivered.set(key, result);
        return result;
      },
      async entitlement({ entitledUntilMs }) {
        entitlements.push(entitledUntilMs);
      },
      async providerQuiet({ key }) {
        quiet.add(key);
      },
    },
  });
  const subscribe = () => runtime.subscribe({ ...input, page: {} });
  const sweep = () => runtime.runDue({ deadlineMs: clock.ms + HOUR, limit: 50 });
  const subscriber = async () => (await storage.get('subscriber', 'buyer'))!;
  const pay = async () => {
    await subscribe();
    payments.push(row(now, '1'));
    await runtime.settle('first.1');
  };
  const start = async () => {
    await pay();
    await sweep();
    await sweep();
  };
  return { ...f, runtime, subscriber, subscribe, pay, start, sweep, state, provider, rows, calls, items, quiet, entitlements, periods: grants, subscriptions };
}
