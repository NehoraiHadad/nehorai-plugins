import { createPayments, InMemoryPaymentsStorage, type CheckoutProvider, type AgreementProvider, type AgreementRead, type AgreementStatus, type GrantResult, type SaleStatus, type SubscriptionHandlers } from '../src/core/index.js';
import { DAY, HOUR } from '../src/core/periods.js';
import { providerError, providerOk } from '../src/types/provider-result.js';
import { policy } from './subscriptions-fixture.js';

export const paypal = { provider: 'paypal', merchantAccount: 'M' };
export const minute = 60_000;
export const plan = { planId: 'monthly', amountMinor: 500, currency: 'ILS', item: { name: 'Monthly' }, details: {} };
const start = Date.parse('2026-01-10T10:00:00Z');

interface Sale { id: string; atMs: number; amountMinor: number; currency: string; status: SaleStatus; visibleAtMs: number }
interface Billing { id: string; reference: string; status: AgreementStatus; statusAtMs: number | null; cycles: number; nextMs: number | null; sales: Sale[] }

/** PayPal as the sandbox showed it: charges at approval, lists late, cannot cancel what nobody approved. */
export function world() {
  const clock = { ms: start };
  const storage = new InMemoryPaymentsStorage();
  const agreements = new Map<string, Billing>();
  const cancels: string[] = [];
  const alerts: string[] = [];
  const state = { down: false, loseCreate: false, loseCancel: false, block: '' as string, lag: 0, salesOpen: true, erased: false, beforeAnswer: async () => {} };
  let sales = 0;
  const month = (ms: number) => { const d = new Date(ms); d.setUTCMonth(d.getUTCMonth() + 1); return d.getTime(); };

  const source = {
    kind: 'agreement' as const,
    account: paypal,
    get salesEnabled() { return state.salesOpen; },
    provider: {
      async readAgreement(id: string) {
        if (state.down) return providerError('unavailable', 'down');
        const a = agreements.get(id)!;
        const read: AgreementRead = {
          id, status: a.status, statusAtMs: a.statusAtMs, reference: a.reference, cyclesCompleted: a.status === 'approval_pending' ? null : a.cycles,
          nextBillingAtMs: a.status === 'cancelled' ? null : a.nextMs, interval: { unit: 'month', count: 1 },
          sales: a.sales.filter((s) => s.visibleAtMs <= clock.ms).map(({ visibleAtMs: _, ...s }) => s).reverse(),
        };
        return providerOk(read);
      },
      async cancelAgreement(id: string): ReturnType<AgreementProvider['cancelAgreement']> {
        cancels.push(id);
        const a = agreements.get(id)!;
        if (state.loseCancel) return providerError('unknown_outcome', 'lost');
        if (a.status !== 'active' && a.status !== 'suspended') return providerError('invalid_request', '404');
        Object.assign(a, { status: 'cancelled', statusAtMs: clock.ms });
        return providerOk({});
      },
    },
  };
  const delivered = new Map<string, GrantResult>();
  const grants: string[] = [];
  const ends: number[] = [];
  const entitled: number[] = [];
  const quiet: string[] = [];
  const reversals: string[] = [];
  const checkouts: CheckoutProvider<object> = {
    account: paypal,
    capabilities: { manualOnly: true, webhookId: 'WH' },
    async prepareCapture() { throw Error('An agreement has no capture'); },
    async observe() { throw Error('An agreement page is never observed as a checkout'); },
    async openPage(checkout) {
      const id = `I-${agreements.size + 1}`;
      agreements.set(id, { id, reference: checkout.reference, status: 'approval_pending', statusAtMs: null, cycles: 0, nextMs: null, sales: [] });
      await state.beforeAnswer();
      if (state.loseCreate) return providerError('unknown_outcome', 'lost');
      const { amountMinor, currency } = checkout.order;
      return providerOk({ url: 'https://paypal/' + id, providerOrderId: id, amountMinor, currency, expiresAtMs: checkout.page.expiresAtMs });
    },
  };
  const handlers: SubscriptionHandlers = {
    async periodPaid({ paymentKey, key, periodEndMs }): Promise<GrantResult> {
      if (delivered.has(key)) return delivered.get(key)!;
      const result: GrantResult = state.erased || state.block === paymentKey ? 'blocked' : (await runtime.canGrant(paymentKey, storage)) ? 'granted' : 'blocked';
      if (result === 'granted' && !grants.includes(paymentKey)) { grants.push(paymentKey); ends.push(periodEndMs); }
      delivered.set(key, result);
      return result;
    },
    async entitlement({ entitledUntilMs }) { entitled.push(entitledUntilMs); },
    async providerQuiet({ subjectId }) { quiet.push(subjectId); },
  };
  const runtime = createPayments({
    app: 'app', storage, now: () => clock.ms,
    handlers: { async fulfil() { throw Error('A first payment is not a checkout sale'); }, async alert({ reason }) { alerts.push(reason); } },
    refunds: { async reversed({ paymentKey }) { reversals.push(paymentKey); } },
    subscriptions: { policy, providers: [source] },
    providers: [checkouts],
    subscriptionHandlers: handlers,
  });

  function charge(id: string, { at = clock.ms, amountMinor = 500, status = 'completed' as SaleStatus } = {}) {
    const a = agreements.get(id)!;
    const sale = { id: `S${++sales}`, atMs: at, amountMinor, currency: 'ILS', status, visibleAtMs: at + state.lag };
    a.sales.push(sale);
    a.cycles++;
    a.nextMs = month(a.nextMs ?? at);
    return sale;
  }
  const approve = (id: string, at = clock.ms) => {
    Object.assign(agreements.get(id)!, { status: 'active', statusAtMs: at });
    return charge(id, { at });
  };
  let orders = 0;
  const subscribe = (more: object = {}) => runtime.subscribe({ account: paypal, subjectId: 'buyer', orderId: `o${++orders}`, plan, validForMs: 3 * HOUR, page: {}, ...more });
  const sweep = () => runtime.runDue({ deadlineMs: clock.ms + HOUR, limit: 50 });
  /** Let time pass with the cron running, as in production. */
  async function pass(ms: number, step = HOUR) {
    const end = clock.ms + ms;
    while (clock.ms < end) {
      clock.ms = Math.min(end, clock.ms + step);
      const { errors } = await sweep();
      if (errors.length) throw Error(JSON.stringify(errors));
    }
  }
  const subscriber = async () => (await storage.get('subscriber', 'buyer'))!;
  const sub = async (n = 1) => (await subscriber()).subscriptions[n - 1];
  const fact = async (sale: { id: string }) => (await storage.get('payment', `paypal:M:${sale.id}`))!;
  const webhook = (id: string) => runtime.observeReference(agreements.get(id)!.reference, paypal, id);
  const refundEvent = (sale: { id: string }, kind: 'refund' | 'dispute' = 'refund') =>
    runtime.ingestProviderEvent({ account: paypal, id: `paypal:M:E-${sale.id}`, source: 'webhook', eventType: 'x', kind, captureId: sale.id });
  async function live() {
    await subscribe();
    const sale = approve('I-1');
    await webhook('I-1');
    return sale;
  }
  return { handlers, clock, storage, agreements, cancels, alerts, state, runtime, grants, ends, entitled, quiet, reversals, source, checkouts, charge, approve, subscribe, sweep, pass, subscriber, sub, fact, webhook, refundEvent, live, month, start };
}
export { DAY, HOUR, policy };
