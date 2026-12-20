import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effect, exerciseStorage, migrations, storageFor } from './storage.js';

const connectionString = process.env.PAYMENTS_TEST_DATABASE_URL;
const storage = (client: pg.Client) => storageFor((sql, params) => client.query<{ value: unknown }>(sql, params));

it.skipIf(!connectionString)('upgrades checkout-only apps from 0001 to 0003 without 0002', async () => {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(migrations[0]);
    const db = storage(client);
    expect(await db.commit([effect('before')])).toBe(true);
    await client.query(migrations[2]);
    expect(await db.get('effect', 'before')).toEqual(effect('before'));
    expect(await db.dueReversals(1, 1)).toEqual([]);
    expect(await db.reversalsForPayment('payment')).toEqual([]);
    expect(await db.subscribersWithOpenOwed(1)).toEqual([]);
  } finally {
    await client.query('rollback');
    await client.end();
  }
});

describe.skipIf(!connectionString)('Postgres', () => {
  const owner = new pg.Client({ connectionString });
  const other = new pg.Client({ connectionString });
  const created: string[] = [];
  let installed = false;

  beforeAll(async () => {
    await owner.connect();
    await other.connect();
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const result = await owner.query('select 1 from pg_roles where rolname = $1', [role]);
      if (!result.rowCount) {
        await owner.query(`create role ${role} nologin`);
        created.push(role);
      }
    }
    // Each migration runs atomically and 0001 fails if the schema already exists.
    for (const sql of migrations) await owner.query(sql);
    installed = true;
  });

  afterAll(async () => {
    try {
      if (installed) {
        await owner.query(`
          drop function if exists public.payments_core_unhandled_events(), public.payments_core_order_events(text,text,text),
            public.payments_core_open_marks(text,text), public.payments_core_stale_marks(bigint);
          drop function if exists public.payments_core_commit(jsonb), public.payments_core_get(text,text),
            public.payments_core_latest_checkout(text), public.payments_core_due_checkouts(bigint,integer),
            public.payments_core_due_effects(bigint,integer), public.payments_core_open_holds(integer),
            public.payments_core_subscribers_with_open_owed(integer),
            public.payments_core_due_subscribers(bigint,integer), public.payments_core_due_pending(bigint,integer),
            public.payments_core_due_reversals(bigint,integer), public.payments_core_reversals_for_payment(text),
            public.payments_core_subscribers_by_customer(text,text,text);
          drop function if exists public.payments_core_grant_get(text,text), public.payments_core_touch_grant(jsonb,text,text[]);
          drop table if exists payments_core.records;
          drop function if exists payments_core.guard_evidence();
          drop table if exists payments_core.grant_guards;
          drop function if exists payments_core.oldest_open_owed(jsonb);
          drop schema if exists payments_core;
        `);
      }
      for (const role of created) await owner.query(`drop role ${role}`);
    } finally {
      await Promise.all([owner.end(), other.end()]);
    }
  });

  async function create() {
    await owner.query('delete from payments_core.records');
    return storage(owner);
  }

  exerciseStorage('Postgres', create);
  it('indexes multi-capture evidence for the array membership predicate', async () => {
    const result = await owner.query(
      "select indexdef from pg_indexes where schemaname='payments_core' and tablename='records'"
    );
    expect(result.rows.some((r) => /using gin.*captureIds/i.test(r.indexdef))).toBe(true);
  });

  it.each(['order', 'capture', 'dispute', 'mark'])('prevents a grant racing a matching %s insert', async (kind) => {
    const { runPostgresGrantTransaction } = await import('../src/index.js');
    const { createPayments } = await import('@nehorai/payments/core');
    const db = await create();
    const account = { provider: 'paypal', merchantAccount: 'shop' };
    const amount = { amountMinor: 500, currency: 'ILS' };
    const runtime = createPayments({
      app: 'shop',
      storage: db,
      refunds: { async reversed() {} },
      handlers: { async fulfil() {}, async alert() {} },
      provider: {
        account,
        capabilities: { manualOnly: true, webhookId: 'WH' },
        async openPage(c) {
          return { ok: true, value: { url: 'https://pay', providerOrderId: 'O', ...amount, expiresAtMs: c.page.expiresAtMs } };
        },
        async prepareCapture() {
          return {};
        },
        async observe() {
          return async () => ({
            status: 'read',
            complete: true,
            readAtMs: Date.now(),
            payments: [
              {
                payment: { paymentId: 'C', ...amount, customerId: null, date: null, documentId: null, paymentMethodId: null },
                shown: 'succeeded',
              },
            ],
          });
        },
      },
    });
    await runtime.startCheckout({
      account,
      order: { ...amount, id: 'a', subjectId: 'buyer', kind: 'credit_pack', latePayment: 'grant', details: {} },
      page: {},
      validForMs: 3600000,
    });
    await runtime.settle('a.1');
    await owner.query('create temp table if not exists credits (n int)');
    const key = 'paypal:shop:C';
    const race = async () =>
      runPostgresGrantTransaction(owner, async (reader) => {
        expect(await runtime.canGrant(key, reader)).toBe(true);
        expect(
          await storage(other).commit([
            kind === 'mark'
              ? { type: 'readMark', version: 1, account, orderId: 'O', checkoutId: 'a.1', id: 'r', openedAtMs: 1 }
              : {
                  type: 'providerEvent',
                  version: 1,
                  account,
                  id: 'e',
                  source: 'webhook',
                  eventType: 'return',
                  kind: 'refund',
                  receivedAtMs: 1,
                  ...(kind === 'order'
                    ? { orderId: 'O' }
                    : kind === 'capture'
                      ? { captureId: 'C' }
                      : { captureIds: ['X', 'C'] }),
                },
          ])
        ).toBe(true);
        await owner.query('insert into credits values (10)');
      });
    await expect(race()).rejects.toMatchObject({ code: '40001' });
    expect((await owner.query('select * from credits')).rows).toEqual([]);
    const retry = runPostgresGrantTransaction(owner, (reader) => runtime.canGrant(key, reader));
    if (kind === 'mark') await expect(retry).rejects.toThrow('in flight');
    else expect(await retry).toBe(false);
  });

  it('has one winner on separate connections even with opposite write orders', async () => {
    const first = await create();
    const second = storage(other);
    for (const version of [1, 2]) {
      const left = [effect('a', version), effect('b', version)];
      const right = left.map((record) => ({ ...record, tries: 1 })).reverse();
      const wins = await Promise.all([first.commit(left), second.commit(right)]);
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect(await second.dueEffects(1, 2)).toEqual(wins[0] ? left : right.reverse());
    }
  });

  it('only lets service_role use the RPCs and keeps the table private', async () => {
    const client = await create();
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await owner.query(`set role ${role}`);
      try {
        await expect(owner.query('select * from payments_core.records')).rejects.toMatchObject({ code: '42501' });
        const calls = [
          () => client.commit([effect('a')]),
          () => client.get('effect', 'a'),
          () => client.latestCheckout('a'),
          () => client.dueCheckouts(1, 2),
          () => client.dueEffects(1, 2),
          () => client.openHolds(2),
          () => client.subscribersWithOpenOwed(2),
          () => client.dueSubscribers(1, 2),
          () => client.duePending(1, 2),
          () => client.dueReversals(1, 2),
          () => client.reversalsForPayment('p'),
          () => client.subscribersByCustomer({ provider: 'sim', merchantAccount: 'test' }, 'c1'),
        ];
        if (role === 'service_role') {
          const results = [];
          for (const call of calls) results.push(await call());
          expect(results).toEqual([true, effect('a'), null, [], [effect('a')], [], [], [], [], [], [], []]);
        } else {
          for (const call of calls) await expect(call()).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await owner.query('reset role');
      }
    }
  });
});
