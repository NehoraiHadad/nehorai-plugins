/** PayPal subscriptions for the shared core: the plan catalog, the approval page, the reads and the cancel. */
import { createHash } from 'node:crypto';
import { providerError, providerOk, type MutationErrorKind } from '@nehorai/payments/types';
import type { AgreementProvider, AgreementRead, Checkout, CheckoutProvider, ProviderAccount } from '@nehorai/payments/core';
import type { PaypalExchange, PaypalProvider } from './paypal-provider.js';
import { mapPaypalError, minorToDecimalString, PAYPAL_ENDPOINTS, paypalErrorCode, readPaypalMoney } from './paypal-types.js';
import type { PaypalErrorResponse, PaypalLink, PaypalMoney, PaypalPlan, PaypalSubscription } from './paypal-types.js';

/** Where the app keeps the PayPal ids of what it sells. PayPal cannot find them by our key. */
export interface PaypalCatalogStore {
  get(key: string): Promise<string | null>;
  /** Keep the first id saved under a key, and return the one that is kept. */
  save(key: string, id: string): Promise<string>;
}

export interface PaypalSubscriptionsConfig {
  app: string;
  /** Shown by PayPal as what is sold. One product holds every plan of the app. */
  productName: string;
  brandName?: string;
  catalog: PaypalCatalogStore;
}

export interface PaypalPlanPage {
  returnUrl: string;
  cancelUrl: string;
  /** For example `he-IL`. */
  locale?: string;
  /** What the buyer subscribes to. The price is the checkout's. */
  plan?: { planId: string; name: string };
}

type Sent = Extract<PaypalExchange, { status: number }>;
type Failed = { message: string; status?: number; code?: string; kind: 'not_sent' | 'lost' | 'answered' };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const time = (value: unknown) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

function failure(answer: PaypalExchange): Failed {
  if (!('status' in answer)) return { kind: answer.sent ? 'lost' : 'not_sent', message: answer.message };
  const body = answer.data as PaypalErrorResponse | null;
  return { kind: 'answered', status: answer.status, code: paypalErrorCode(body), message: mapPaypalError(body, answer.status, answer.operation) };
}

/** Only an explicit refusal proves that nothing was made. */
function mutationKind({ kind, status = 0 }: Failed): MutationErrorKind {
  if (kind === 'not_sent' || status === 429) return 'not_sent';
  if (kind === 'lost' || status >= 500 || status === 408 || status === 409) return 'unknown_outcome';
  if (status === 401 || status === 403) return 'unauthorized';
  return status === 400 ? 'invalid_request' : status >= 400 ? 'rejected' : 'unknown_outcome';
}

const mutationError = (f: Failed) => providerError(mutationKind(f), f.message, { providerCode: f.code, httpStatus: f.status });
const missing = (f: Failed) => f.status === 404 && f.code === 'RESOURCE_NOT_FOUND';

const statuses: Record<string, AgreementRead['status']> = {
  APPROVAL_PENDING: 'approval_pending', APPROVED: 'approved', ACTIVE: 'active', SUSPENDED: 'suspended', CANCELLED: 'cancelled', EXPIRED: 'expired',
};
const saleStatuses: Record<string, AgreementRead['sales'][number]['status']> = {
  COMPLETED: 'completed', PARTIALLY_REFUNDED: 'partially_refunded', REFUNDED: 'refunded', PENDING: 'pending', DECLINED: 'declined', FAILED: 'declined',
};

export function paypalAgreements(
  client: PaypalProvider,
  account: ProviderAccount,
  config: PaypalSubscriptionsConfig,
  now: () => number
): AgreementProvider & { openPage: CheckoutProvider<PaypalPlanPage>['openPage'] } {
  /** The stored id, or a new one. PayPal answers a repeated request id with the object it already made. */
  async function catalogId(key: string[], path: string, body: object): Promise<{ id: string } | Failed> {
    const name = key.join(':');
    const known = await config.catalog.get(name);
    if (known) return { id: known };
    const answer = await client.exchange('POST', path, { body, idempotencyKey: hash(['catalog', ...key]) });
    const id = 'status' in answer && answer.ok ? (answer.data as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || !id) return failure(answer);
    return { id: await config.catalog.save(name, id) };
  }

  const billing = ({ amountMinor, currency }: Checkout['order']) => ({
    billing_cycles: [{
      frequency: { interval_unit: 'MONTH', interval_count: 1 },
      tenure_type: 'REGULAR',
      sequence: 1,
      total_cycles: 0,
      pricing_scheme: { fixed_price: { currency_code: currency, value: minorToDecimalString(amountMinor, currency) } },
    }],
    // An unpaid month is never added to the next one: each charge must be one month's price.
    payment_preferences: { auto_bill_outstanding: false, setup_fee_failure_action: 'CANCEL', payment_failure_threshold: 1 },
  });

  /** The buyer must never approve terms that differ from ours, whoever changed the plan at PayPal. */
  function sells(plan: PaypalPlan, ids: { plan: string; product: string }, order: Checkout['order']) {
    const [cycle, ...others] = plan.billing_cycles ?? [];
    const price = readPaypalMoney(cycle?.pricing_scheme?.fixed_price);
    const fee = plan.payment_preferences?.setup_fee?.value;
    const taxes = plan.taxes as { percentage?: string; inclusive?: boolean } | undefined;
    return (
      plan.id === ids.plan && plan.product_id === ids.product &&
      plan.status === 'ACTIVE' && !others.length &&
      cycle?.tenure_type === 'REGULAR' && cycle.total_cycles === 0 &&
      cycle.frequency?.interval_unit === 'MONTH' && cycle.frequency.interval_count === 1 &&
      price?.amountMinor === order.amountMinor && price.currency === order.currency &&
      plan.payment_preferences?.auto_bill_outstanding === false && plan.payment_preferences.payment_failure_threshold === 1 &&
      // PayPal includes the tax in the price unless told otherwise.
      (taxes?.inclusive !== false || Number(taxes.percentage) === 0) && (fee === undefined || Number(fee) === 0)
    );
  }

  async function planFor(order: Checkout['order'], plan: { planId: string; name: string }): Promise<{ id: string } | Failed> {
    // A new price is a new plan. Existing agreements keep the plan they approved.
    const scope = [client.environment, account.merchantAccount, config.app];
    const product = await catalogId([...scope, 'product'], PAYPAL_ENDPOINTS.CREATE_PRODUCT, { name: config.productName, type: 'DIGITAL' });
    if (!('id' in product)) return product;
    const found = await catalogId([...scope, plan.planId, String(order.amountMinor), order.currency], PAYPAL_ENDPOINTS.CREATE_PLAN, {
      product_id: product.id, name: plan.name, status: 'ACTIVE', ...billing(order),
    });
    if (!('id' in found)) return found;
    const answer = await client.exchange('GET', PAYPAL_ENDPOINTS.getPlan(found.id));
    if (!('status' in answer) || !answer.ok) return failure(answer);
    if (!sells(answer.data as PaypalPlan, { plan: found.id, product: product.id }, order)) return { kind: 'answered', status: 400, message: `PayPal plan ${found.id} does not match what is sold` };
    return found;
  }

  /** Every sale of the agreement, or null when any part of the list could not be read. */
  async function salesOf(id: string, createdMs: number): Promise<AgreementRead['sales'] | Failed> {
    // Whole seconds, so that a page link names the same range whatever precision PayPal writes it in.
    const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
    const range = { start_time: iso(createdMs - 86_400_000), end_time: iso(now() + 60_000) };
    const list = `${PAYPAL_ENDPOINTS.getSubscription(id)}/transactions`;
    /** The next page, or null when the link leads out of this history. Only its path and query are ever used. */
    const follow = (href: unknown) => {
      if (typeof href !== 'string' || !URL.canParse(href, 'https://paypal.invalid')) return null;
      const { pathname, search, searchParams } = new URL(href, 'https://paypal.invalid');
      const same = Object.entries(range).every(([key, value]) => time(searchParams.get(key)) === time(value));
      return pathname === list && same ? pathname + search : null;
    };
    let path: string | undefined = `${list}?${new URLSearchParams(range)}`;
    const sales = new Map<string, AgreementRead['sales'][number]>();
    const declared = new Set<unknown>();
    for (let page = 0; path; page++) {
      const answer = await client.exchange('GET', path);
      if (!('status' in answer) || !answer.ok) return failure(answer);
      const body = answer.data as { transactions?: unknown; links?: PaypalLink[]; total_items?: unknown; total_pages?: number };
      const unusable = (message: string): Failed => ({ kind: 'answered', status: answer.status, message });
      if (body.total_items !== undefined) declared.add(body.total_items);
      // PayPal may leave the list out when it is empty. A count that says otherwise is caught below.
      if (body.transactions !== undefined && !Array.isArray(body.transactions)) return unusable('The sale list has no rows');
      for (const row of (body.transactions ?? []) as Array<Record<string, unknown>>) {
        const money = readPaypalMoney((row.amount_with_breakdown as { gross_amount?: PaypalMoney } | undefined)?.gross_amount);
        const status = saleStatuses[String(row.status)];
        const atMs = time(row.time);
        if (typeof row.id !== 'string' || !row.id || !money || !status || atMs === null) return unusable('Unknown sale row');
        sales.set(row.id, { id: row.id, atMs, ...money, status });
      }
      const next = body.links?.find((link) => link.rel?.toLowerCase() === 'next');
      if (!next && (body.total_pages ?? 1) > page + 1) return unusable('The sale list is cut');
      if (page === 50) return unusable('The sale list does not end');
      if (next) {
        const target = follow(next.href);
        if (!target) return unusable('The next page is not of this sale list');
        path = target;
      } else path = undefined;
      if (!path && [...declared].some((count) => count !== sales.size)) return unusable('The sale list does not hold the declared number of sales');
    }
    return [...sales.values()];
  }

  const unreadable = (f: Failed) => providerError(f.status === 401 || f.status === 403 ? 'unauthorized' : 'unavailable', f.message, { providerCode: f.code, httpStatus: f.status });

  return {
    async openPage(checkout, page) {
      const { order, reference } = checkout;
      if (!page.plan) return providerError('invalid_request', 'A subscription page needs its plan');
      const plan = await planFor(order, page.plan);
      // Nothing the buyer could pay was made yet.
      if (!('id' in plan)) {
        const kind = mutationKind(plan);
        return providerError(kind === 'unknown_outcome' ? 'not_sent' : kind, plan.message, { providerCode: plan.code, httpStatus: plan.status });
      }
      const answer = await client.exchange('POST', PAYPAL_ENDPOINTS.CREATE_SUBSCRIPTION, {
        idempotencyKey: hash([account, 'create', reference]),
        body: {
          plan_id: plan.id,
          custom_id: reference,
          application_context: {
            return_url: page.returnUrl,
            cancel_url: page.cancelUrl,
            ...(config.brandName && { brand_name: config.brandName }),
            ...(page.locale && { locale: page.locale }),
            user_action: 'SUBSCRIBE_NOW',
            shipping_preference: 'NO_SHIPPING',
          },
        },
      });
      if (!('status' in answer) || !answer.ok) return mutationError(failure(answer));
      const made = answer.data as PaypalSubscription;
      const url = made.links?.find((link) => link.rel === 'approve' || link.rel === 'payer-action')?.href;
      if (!made.id || !url)
        return providerError('unknown_outcome', 'Missing PayPal subscription or approval link', made.id ? { evidence: { agreementId: made.id } } : {});
      return providerOk({ url, providerOrderId: made.id, amountMinor: order.amountMinor, currency: order.currency, expiresAtMs: checkout.page.expiresAtMs });
    },

    async readAgreement(id) {
      const answer = await client.exchange('GET', `${PAYPAL_ENDPOINTS.getSubscription(id)}?fields=plan`);
      if (!('status' in answer) || !answer.ok) {
        const failed = failure(answer);
        if (!missing(failed)) return unreadable(failed);
        return providerOk({ id, status: 'missing', statusAtMs: null, reference: null, cyclesCompleted: null, nextBillingAtMs: null, interval: { unit: 'month', count: 1 }, sales: [] });
      }
      const sub = answer.data as PaypalSubscription & { plan?: PaypalPlan };
      const createdMs = time(sub.create_time);
      const frequency = sub.plan?.billing_cycles?.find((cycle) => cycle.tenure_type === 'REGULAR')?.frequency;
      const unit = frequency?.interval_unit === 'MONTH' ? 'month' : frequency?.interval_unit === 'DAY' ? 'day' : null;
      const count = frequency?.interval_count ?? 1;
      if (sub.id !== id || typeof sub.custom_id !== 'string' || createdMs === null || !unit)
        return providerError('unavailable', 'Unusable PayPal subscription', { httpStatus: (answer as Sent).status });
      const status = statuses[sub.status ?? ''] ?? 'unknown';
      let sales = await salesOf(id, createdMs);
      if (!Array.isArray(sales)) {
        // PayPal has no list at all for an agreement nobody approved.
        if (status !== 'approval_pending' || !missing(sales)) return unreadable(sales);
        sales = [];
      }
      const info = sub.billing_info as { next_billing_time?: string; cycle_executions?: Array<{ tenure_type?: string; cycles_completed?: number }> } | undefined;
      return providerOk({
        id,
        status,
        statusAtMs: time(sub.status_update_time),
        reference: sub.custom_id,
        cyclesCompleted: info?.cycle_executions?.find((cycle) => cycle.tenure_type === 'REGULAR')?.cycles_completed ?? null,
        nextBillingAtMs: time(info?.next_billing_time),
        interval: { unit, count },
        sales,
      });
    },

    async cancelAgreement(id, reason) {
      const answer = await client.exchange('POST', PAYPAL_ENDPOINTS.cancelSubscription(id), { body: { reason: reason.slice(0, 128) || 'Canceled' } });
      return 'status' in answer && answer.ok ? providerOk({ agreementId: id }) : mutationError(failure(answer));
    },
  };
}
