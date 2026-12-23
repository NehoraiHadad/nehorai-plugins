import { readFileSync } from 'node:fs';
import { runPaymentsStorageSuite } from '@nehorai/payments-conformance/storage';
import type { Effect, SubscriptionStorage } from '@nehorai/payments/core';
import { describe, expect, it } from 'vitest';
import { createPostgresPaymentsStorage } from '../src/index.js';

export const migrations = [
  readFileSync(new URL('../sql/0001_payments_core.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../sql/0002_payments_subscriptions.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../sql/0003_payments_reversals.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../sql/0004_payments_evidence.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../sql/0005_payments_undecided_pending.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../sql/0006_payments_subscription_accounts.sql', import.meta.url), 'utf8'),
];

const SETOF_FUNCTIONS = new Set([
  'payments_core_unhandled_events', 'payments_core_order_events', 'payments_core_open_marks', 'payments_core_stale_marks',
  'payments_core_due_checkouts',
  'payments_core_due_effects',
  'payments_core_open_holds',
  'payments_core_subscribers_with_open_owed',
  'payments_core_due_subscribers',
  'payments_core_due_pending',
  'payments_core_due_reversals',
  'payments_core_reversals_for_payment',
  'payments_core_subscribers_by_customer',
  'payments_core_undecided_pending',
]);

type Query = (sql: string, params: unknown[]) => Promise<{ rows: { value: unknown }[] }>;

export function storageFor(query: Query) {
  return createPostgresPaymentsStorage(async (fn, args) => {
    // Named arguments check the same parameter names PostgREST will use.
    // Bind JSON as text so both drivers send the same bytes for an array.
    const params = Object.keys(args).map((key, i) =>
      key === 'records' ? 'records => $1::text::jsonb' : `${key} => $${i + 1}`
    );
    const values = 'records' in args ? [JSON.stringify(args.records)] : Object.values(args);
    const { rows } = await query(`select public.${fn}(${params.join(', ')}) as value`, values);
    return SETOF_FUNCTIONS.has(fn) ? rows.map((row) => row.value) : rows[0]!.value;
  });
}

export function effect(id: string, version = 1): Effect {
  return {
    type: 'effect', id, version, dueAtMs: 1, createdAtMs: 1, doneAtMs: null, tries: 0, lastError: null,
    task: { kind: 'alert', alert: { reason: 'payment_held', checkoutId: null, paymentId: null, detail: id } },
  };
}

export function exerciseStorage(name: string, create: () => Promise<SubscriptionStorage>) {
  runPaymentsStorageSuite({ name, create, sample: 25 }, { describe, it });

  it('rejects a repeated key even when a different key conflicts first', async () => {
    const storage = await create();
    const a = effect('a');
    const b = effect('b');
    expect(await storage.commit([a])).toBe(true);
    await expect(storage.commit([a, b, effect('b', 2)])).rejects.toThrow(/twice/);
    expect(await storage.get('effect', 'b')).toBeNull();
    expect(await storage.get('effect', 'a')).toEqual(a);
  });
}
