import { readFileSync } from 'node:fs'
import { setupDatabase, teardownDatabase, type TestDatabase } from './database.js'

const migration = readFileSync(new URL('../../sql/0001_credit_lots.sql', import.meta.url), 'utf8')

export async function setupLotDatabase() {
  const ctx = await setupDatabase()
  await ctx.pool.query(`begin; set local lock_timeout = '5s'; ${migration} commit;`)
  return ctx
}

export async function teardownLotDatabase(ctx: TestDatabase) {
  await ctx.pool.query('drop table if exists credit_lot_ledgers, credit_lots, credit_lot_events, credit_lot_draws')
  await teardownDatabase(ctx)
}
