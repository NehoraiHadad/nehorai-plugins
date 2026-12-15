import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe } from 'vitest';
import { exerciseStorage, migration, storageFor } from './storage.js';

describe.skipIf(process.env.PAYMENTS_TEST_DATABASE_URL)('PGlite without Supabase roles', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(migration);
  }, 30_000);

  afterAll(async () => {
    await db.close();
  });

  exerciseStorage('PGlite', async () => {
    await db.exec('delete from payments_core.records');
    return storageFor((sql, params) => db.query<{ value: unknown }>(sql, params));
  });
});
