import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { pgTable, uuid } from 'drizzle-orm/pg-core'
import { orderedGrantTests } from '../../../credits/__tests__/helpers/ordered-grants.js'
import { verifyColumns } from '../../src/migrations/index.js'
import { DrizzleCreditRepository } from '../../src/repository/index.js'
import { describeIntegration, setupDatabase, teardownDatabase, type TestDatabase } from '../helpers/database.js'

const erased = pgTable('erased_subjects', { subject: uuid('subject').primaryKey() })

describeIntegration('ordered grants (PostgreSQL)', () => {
  let ctx: TestDatabase
  beforeAll(async () => {
    ctx = await setupDatabase()
    await ctx.pool.query('CREATE TABLE erased_subjects (subject uuid PRIMARY KEY)')
  })
  afterAll(async () => {
    await ctx.pool.query('DROP TABLE erased_subjects')
    await teardownDatabase(ctx)
  })

  orderedGrantTests(userId => {
    let landed = false
    return {
      repo: new DrizzleCreditRepository(ctx.db),
      guard: { column: erased.subject, value: userId },
      async erase() {
        await ctx.db.transaction(async tx => {
          await tx.insert(erased).values({ subject: userId })
          // Still holding the marker table's writer lock. A winning grant must be visible now.
          const entries = await new DrizzleCreditRepository(tx).getJournalEntries({
            userId, source: 'subscription_grant',
          })
          landed = entries.length > 0
        })
      },
      grantedBeforeErasure: async () => landed,
    }
  })

  it('waits for an erasure that marks the account and then removes its balance, without deadlock', async () => {
    const userId = randomUUID()
    const repo = new DrizzleCreditRepository(ctx.db)
    await repo.initializeUserCredits(userId, 'free', 5)
    let grant!: ReturnType<typeof repo.grantSubscriptionCycle>
    await ctx.db.transaction(async tx => {
      await tx.insert(erased).values({ subject: userId })
      grant = repo.grantSubscriptionCycle({
        userId,
        grantKey: 'cycle',
        order: { sequence: 1, period: 0 },
        unlessExists: { column: erased.subject, value: userId },
        tier: 'premium',
        credits: 100,
        monthlyResetAt: new Date(),
        subscriptionExpiresAt: new Date(),
        description: 'Subscription period',
      })
      await vi.waitFor(async () => {
        const locks = await tx.execute(sql`
          SELECT 1 FROM pg_locks WHERE relation = 'erased_subjects'::regclass
            AND mode = 'ShareLock' AND NOT granted
        `)
        expect(locks.rows).toHaveLength(1)
      }, { timeout: 5000 })
      await tx.execute(sql`DELETE FROM credit_balances WHERE user_id = ${userId}`)
    })
    expect(await grant).toBe('blocked')
    expect(await repo.getUserCredits(userId)).toBeNull()
  })

  it('detects a missing grant order column', async () => {
    await expect(ctx.db.transaction(async tx => {
      await tx.execute(sql`ALTER TABLE credit_balances DROP COLUMN last_grant_order`)
      await verifyColumns(tx)
    })).rejects.toThrow('credit_balances.last_grant_order')
  })
})
