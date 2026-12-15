import type {
  Checkout,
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
    commit: (records) => call('payments_core_commit', { records }) as Promise<boolean>,
    get: <T extends RecordType>(type: T, id: string) =>
      call('payments_core_get', { record_type: type, record_id: id }) as Promise<RecordOf<T> | null>,
    latestCheckout: (orderId) =>
      call('payments_core_latest_checkout', { order_id: orderId }) as Promise<Checkout | null>,
    dueCheckouts: (nowMs, limit) =>
      call('payments_core_due_checkouts', { now_ms: nowMs, max_rows: limit }) as Promise<Checkout[]>,
    dueEffects: (nowMs, limit) =>
      call('payments_core_due_effects', { now_ms: nowMs, max_rows: limit }) as Promise<Effect[]>,
    openHolds: (limit) => call('payments_core_open_holds', { max_rows: limit }) as Promise<PaymentFact[]>,
    subscribersWithOpenOwed: (limit) =>
      call('payments_core_subscribers_with_open_owed', { max_rows: limit }) as Promise<Subscriber[]>,
    dueSubscribers: (nowMs, limit) =>
      call('payments_core_due_subscribers', { now_ms: nowMs, max_rows: limit }) as Promise<Subscriber[]>,
    dueReversals: (nowMs, limit) =>
      call('payments_core_due_reversals', { now_ms: nowMs, max_rows: limit }) as Promise<Reversal[]>,
    reversalsForPayment: (key) => call('payments_core_reversals_for_payment', { payment_key: key }) as Promise<Reversal[]>,
    duePending: (nowMs, limit) =>
      call('payments_core_due_pending', { now_ms: nowMs, max_rows: limit }) as Promise<PendingPayment[]>,
    subscribersByCustomer: ({ provider, merchantAccount }, customerId) =>
      call('payments_core_subscribers_by_customer', {
        provider,
        merchant_account: merchantAccount,
        customer_id: customerId,
      }) as Promise<Subscriber[]>,
  };
}
