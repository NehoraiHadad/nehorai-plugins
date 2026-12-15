import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effect, exerciseStorage, migration, storageFor } from './storage.js';

const connectionString = process.env.PAYMENTS_TEST_DATABASE_URL;
const storage = (client: pg.Client) => storageFor((sql, params) => client.query<{ value: unknown }>(sql, params));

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
    // One query installs everything atomically and fails if the schema already exists.
    await owner.query(migration);
    installed = true;
  });

  afterAll(async () => {
    try {
      if (installed) {
        await owner.query(`
          drop function public.payments_core_commit(jsonb), public.payments_core_get(text,text),
            public.payments_core_latest_checkout(text), public.payments_core_due_checkouts(bigint,integer),
            public.payments_core_due_effects(bigint,integer), public.payments_core_open_holds(integer);
          drop table payments_core.records;
          drop schema payments_core;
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
        ];
        if (role === 'service_role') {
          const results = [];
          for (const call of calls) results.push(await call());
          expect(results).toEqual([true, effect('a'), null, [], [effect('a')], []]);
        } else {
          for (const call of calls) await expect(call()).rejects.toMatchObject({ code: '42501' });
        }
      } finally {
        await owner.query('reset role');
      }
    }
  });
});
