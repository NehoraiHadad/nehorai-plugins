import type { Checkout, Effect, PaymentFact, PaymentsStorage, RecordOf, RecordType } from '@nehorai/payments/core';

type Call = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

/** The caller returns the RPC result (an array for SETOF) and throws on database errors. */
export function createPostgresPaymentsStorage(call: Call): PaymentsStorage {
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
  };
}
