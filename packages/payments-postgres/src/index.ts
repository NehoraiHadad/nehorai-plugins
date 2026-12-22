import type {
  GrantReader,
  Checkout,
  ProviderEvent,
  ReadMark,
  Effect,
  PaymentFact,
  PendingPayment,
  Reversal,
  RecordOf,
  RecordType,
  Subscriber,
  SubscriptionStorage,
} from '@nehorai/payments/core';

type Call = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

/** The caller returns the RPC result (an array for SETOF) and throws on database errors. */
export function createPostgresPaymentsStorage(call: Call): SubscriptionStorage {
  return {
    unhandledEvents: () => call('payments_core_unhandled_events', {}) as Promise<ProviderEvent[]>,
    eventsForOrder: (account, order_id, capture_id) =>
      call('payments_core_order_events', { acct: JSON.stringify(account), order_id, capture_id: capture_id ?? null }) as Promise<
        ProviderEvent[]
      >,
    openReadMarks: (account, order_id) =>
      call('payments_core_open_marks', { acct: JSON.stringify(account), order_id }) as Promise<ReadMark[]>,
    staleReadMarks: (until_ms) => call('payments_core_stale_marks', { until_ms }) as Promise<ReadMark[]>,
    commit: (records) => call('payments_core_commit', { records }) as Promise<boolean>,
    get: <T extends RecordType>(type: T, id: string) =>
      call('payments_core_get', { record_type: type, record_id: id }) as Promise<RecordOf<T> | null>,
    latestCheckout: (orderId) => call('payments_core_latest_checkout', { order_id: orderId }) as Promise<Checkout | null>,
    dueCheckouts: (nowMs, limit) => call('payments_core_due_checkouts', { now_ms: nowMs, max_rows: limit }) as Promise<Checkout[]>,
    dueEffects: (nowMs, limit) => call('payments_core_due_effects', { now_ms: nowMs, max_rows: limit }) as Promise<Effect[]>,
    openHolds: (limit) => call('payments_core_open_holds', { max_rows: limit }) as Promise<PaymentFact[]>,
    subscribersWithOpenOwed: (limit) => call('payments_core_subscribers_with_open_owed', { max_rows: limit }) as Promise<Subscriber[]>,
    dueSubscribers: (nowMs, limit) => call('payments_core_due_subscribers', { now_ms: nowMs, max_rows: limit }) as Promise<Subscriber[]>,
    dueReversals: (nowMs, limit) => call('payments_core_due_reversals', { now_ms: nowMs, max_rows: limit }) as Promise<Reversal[]>,
    reversalsForPayment: (key) => call('payments_core_reversals_for_payment', { payment_key: key }) as Promise<Reversal[]>,
    duePending: (nowMs, limit) => call('payments_core_due_pending', { now_ms: nowMs, max_rows: limit }) as Promise<PendingPayment[]>,
    subscribersByCustomer: ({ provider, merchantAccount }, customerId) =>
      call('payments_core_subscribers_by_customer', {
        provider,
        merchant_account: merchantAccount,
        customer_id: customerId,
      }) as Promise<Subscriber[]>,
    undecidedPending: ({ provider, merchantAccount }, customerId) =>
      call('payments_core_undecided_pending', {
        provider,
        merchant_account: merchantAccount,
        customer_id: customerId,
      }) as Promise<PendingPayment[]>,
  };
}

/** Use a dedicated idle connection for the entire callback, including the credit write. Retry the whole transaction on 40001 or 40P01. */
export async function runPostgresGrantTransaction<T>(
  client: { query(sql: string, params?: unknown[]): Promise<{ rows: { value: unknown }[] }> },
  work: (reader: GrantReader) => Promise<T>
): Promise<T> {
  const guards = new Map<string, { account: string; order: string; captures: Set<string> }>();
  function guard(account: string, order: string, capture?: string) {
    const key = JSON.stringify([account, order]);
    const entry = guards.get(key) ?? { account, order, captures: new Set<string>() };
    if (capture !== undefined) entry.captures.add(capture);
    guards.set(key, entry);
  }

  await client.query('begin isolation level repeatable read');
  try {
    const result = await work({
      async get<K extends RecordType>(type: K, id: string) {
        const { rows } = await client.query('select public.payments_core_grant_get($1,$2) as value', [type, id]);
        return rows[0]!.value as RecordOf<K> | null;
      },
      async openReadMarks(account, order) {
        const acct = JSON.stringify(account);
        guard(acct, order);
        const { rows } = await client.query('select public.payments_core_open_marks($1,$2) as value', [acct, order]);
        return rows.map(({ value }) => value as ReadMark);
      },
      async eventsForOrder(account, order, capture) {
        const acct = JSON.stringify(account);
        guard(acct, order, capture);
        const { rows } = await client.query('select public.payments_core_order_events($1,$2,$3) as value', [acct, order, capture ?? null]);
        return rows.map(({ value }) => value as ProviderEvent);
      },
    });
    // Validate even empty query results against writes since our snapshot.
    for (const { account, order, captures } of guards.values()) {
      await client.query('select public.payments_core_touch_grant($1,$2,$3)', [account, order, [...captures]]);
    }
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}
