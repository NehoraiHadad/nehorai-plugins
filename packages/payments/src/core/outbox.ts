import type { Effect, PaymentsRecord } from './records.js';
import type { PaymentsStorage } from './storage.js';

export interface Outbox {
  /** Forget an effect this call is running now, so it is not run twice. */
  take(id: string): void;
  /** Run every effect this call created, including those created while running them. Never throws. */
  drain(run: (effect: Effect) => Promise<unknown>): Promise<void>;
}

/**
 * A view of `storage` that remembers the effects its successful commits created (version 1).
 * Claims and completions of existing effects are not new work and are not remembered.
 *
 * A commit that throws remembers nothing: whether it wrote is unknown, and `runDue` finds the
 * effect if it did. An effect that fails while drained stays due, and `runDue` retries it.
 */
export function outbox<S extends PaymentsStorage>(storage: S): Outbox & { db: S } {
  const pending = new Map<string, Effect>();
  async function commit(records: readonly PaymentsRecord[]) {
    const written = await storage.commit(records);
    if (written) for (const record of records) if (record.type === 'effect' && record.version === 1) pending.set(record.id, record);
    return written;
  }
  const db = new Proxy(storage, {
    get(target, property) {
      if (property === 'commit') return commit;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db,
    take: (id) => void pending.delete(id),
    async drain(run) {
      // A Map visits entries added while iterating: follow-up effects run too.
      for (const effect of pending.values()) {
        pending.delete(effect.id);
        try {
          await run(effect);
        } catch {
          // The effect stays due. runDue retries it; the call's own commit already happened.
        }
      }
    },
  };
}
