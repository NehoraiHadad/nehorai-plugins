import { readFileSync } from 'node:fs';
import { runPaymentsStorageSuite } from '@nehorai/payments-conformance/storage';
import type { Effect, PaymentsStorage } from '@nehorai/payments/core';
import { describe, expect, it } from 'vitest';
import { createPostgresPaymentsStorage } from '../src/index.js';

export const migration = readFileSync(new URL('../sql/0001_payments_core.sql', import.meta.url), 'utf8');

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
    return ['payments_core_due_checkouts', 'payments_core_due_effects', 'payments_core_open_holds'].includes(fn)
      ? rows.map((row) => row.value)
      : rows[0]!.value;
  });
}

export function effect(id: string, version = 1): Effect {
  return {
    type: 'effect', id, version, dueAtMs: 1, createdAtMs: 1, doneAtMs: null, tries: 0, lastError: null,
    task: { kind: 'alert', alert: { reason: 'payment_held', checkoutId: null, paymentId: null, detail: id } },
  };
}

export function exerciseStorage(name: string, create: () => Promise<PaymentsStorage>) {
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
