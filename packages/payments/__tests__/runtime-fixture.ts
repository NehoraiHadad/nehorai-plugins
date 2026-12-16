import {
  createPayments,
  InMemoryPaymentsStorage,
  type CheckoutProvider,
  type EffectHandlers,
  type Order,
  type ProviderPayment,
  type RefundResult,
  type Shown,
} from '../src/core/index.js';

export const minute = 60_000;
export const order: Order = {
  id: 'a', amountMinor: 500, currency: 'ILS', kind: 'pack', subjectId: 'buyer', latePayment: 'hold', details: { credits: 10 },
};
export const account = { provider: 'sim', merchantAccount: 'test' };
export const input = { order, account, validForMs: 60 * minute, page: 'pack' };

export function listed(paymentId = '1', amountMinor = 500, shown: Shown = 'succeeded') {
  const payment: ProviderPayment = {
    paymentId, amountMinor, currency: 'ILS', customerId: null, paymentMethodId: null, date: null, documentId: null,
  };
  return { payment, shown };
}

export function accepted(result: RefundResult) {
  if (!result.ok) throw Error(result.reason);
  return result.reversal;
}

export function proof(amountMinor = 500, reference = 'return-1') {
  return { by:'operator',amountMinor,currency:'ILS',reference,evidence:'case-1',effectiveAtMs:123 };
}

export function fixture() {
  const storage = new InMemoryPaymentsStorage();
  const clock = { ms: 1_800_000_000_000 };
  const now = () => clock.ms;
  const pages: string[] = [];
  const observations: string[] = [];
  const payments: ReturnType<typeof listed>[] = [];
  const provider: CheckoutProvider<string> = {
    async openPage(checkout, page) {
      pages.push(checkout.reference);
      const { amountMinor, currency } = checkout.order;
      const url = `https://pay.example/${page}/${checkout.id}`;
      return { ok: true, value: { url, amountMinor, currency, expiresAtMs: checkout.page.expiresAtMs } };
    },
    async observe() {
      const readAtMs = now();
      const rows = [...payments];
      return async ({ id }) => {
        observations.push(id);
        return { status: 'read', complete: true, readAtMs, payments: rows };
      };
    },
  };
  const grants = new Map<string, Order>();
  const alerts: string[] = [];
  const closed: string[] = [];
  const handlers: EffectHandlers = {
    async fulfil({ key, order }) { grants.set(key, order); },
    async alert({ reason }) { alerts.push(reason); },
    async close({ checkoutId }) { closed.push(checkoutId); },
  };
  const runtime = createPayments({ refunds: { async reversed() {} }, app: 'app', storage, provider, handlers, now });
  const sweep = (limit = 10) => runtime.runDue({ deadlineMs: now() + minute, limit });
  return { storage, clock, provider, pages, observations, payments, handlers, grants, alerts, closed, runtime, sweep };
}
