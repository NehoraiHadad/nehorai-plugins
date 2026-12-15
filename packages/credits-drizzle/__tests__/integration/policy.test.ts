import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { CreditErrorCode } from '@nehorai/credits'
import { SCENARIOS, checkScenario } from '../../../credits/__tests__/helpers/hold-close-order.js'
import { createDrizzleCreditRepository, DrizzleCreditRepository } from '../../src/repository/index.js'
import {
  countJournal,
  describeIntegration,
  newUserId,
  seedBalance,
  setupDatabase,
  teardownDatabase,
  truncateAll,
  type TestDatabase,
} from '../helpers/database.js'

describeIntegration('credit policies (PostgreSQL)', () => {
  let ctx: TestDatabase
  let id: string
  const due = new Date('2020-01-01T00:00:00Z')

  beforeAll(async () => { ctx = await setupDatabase() })
  afterAll(async () => { await teardownDatabase(ctx) })
  beforeEach(async () => {
    await truncateAll(ctx.pool)
    id = newUserId()
  })

  async function seed(balance = 7, bonusCredits = 0, tier = 'free') {
    await seedBalance(ctx.pool, id, { balance, bonusCredits, tier, monthlyUsed: 18 })
    await ctx.pool.query(
      'UPDATE credit_balances SET monthly_reset_at = $2, subscription_expires_at = $2 WHERE user_id = $1',
      [id, due]
    )
  }

  async function snapshot() {
    return (await ctx.pool.query('SELECT xmin, * FROM credit_balances WHERE user_id = $1', [id])).rows[0]
  }

  it.each([[7, 0], [0, 0], [0, 11]])('keeps balance %i and bonus %i with a zero limit', async (balance, bonusCredits) => {
    await seed(balance, bonusCredits)
    const resolveMonthlyReset = vi.fn(({ balance }: { balance: number }) => ({ balance, monthlyLimit: 0 }))
    const repo = createDrizzleCreditRepository(ctx.db, { resolveMonthlyReset })
    const result = await repo.atomicMonthlyReset(id, 'premium', due)
    expect(resolveMonthlyReset).toHaveBeenCalledWith({ tier: 'free', balance })
    expect(result.wasReset).toBe(true)
    expect(await repo.getUserCredits(id)).toMatchObject({ balance, bonusCredits, monthlyLimit: 0, monthlyUsed: 0 })
    expect(Date.parse(result.credits.monthlyResetAt)).toBeGreaterThan(due.getTime())
    expect(await countJournal(ctx.pool, id)).toBe(0)
  })

  it('leaves even the row version unchanged for null', async () => {
    await seed()
    const before = await snapshot()
    const repo = new DrizzleCreditRepository(ctx.db, { resolveMonthlyReset: () => null })
    expect((await repo.atomicMonthlyReset(id, 'free', due)).wasReset).toBe(false)
    expect(await snapshot()).toEqual(before)
    expect(await countJournal(ctx.pool, id)).toBe(0)
  })

  it('resolves only the winning reset and preserves an omitted limit', async () => {
    await seed()
    const resolveMonthlyReset = vi.fn(() => ({ balance: 9 }))
    const repo = new DrizzleCreditRepository(ctx.db, { resolveMonthlyReset })
    const reset = () => repo.atomicMonthlyReset(id, 'free', due)
    const results = await Promise.all([reset(), reset()])
    expect(results.filter(r => r.wasReset)).toHaveLength(1)
    expect(resolveMonthlyReset).toHaveBeenCalledTimes(1)
    expect(await repo.getUserCredits(id)).toMatchObject({ balance: 9, monthlyLimit: 1000 })
    expect(await countJournal(ctx.pool, id, 'monthly_reset')).toBe(1)
  })

  it('applies both policies in an outer transaction and respects the hold floor', async () => {
    await seed(100, 10, 'premium')
    await ctx.db.transaction(async tx => {
      const repo = createDrizzleCreditRepository(tx, {
        getDowngradeBalanceCap: () => 4,
        resolveMonthlyReset: ({ balance }) => ({ balance, monthlyLimit: 0 }),
      })
      const hold = await repo.reserveCreditsV2({
        userId: id, amount: 30, operationType: 'story_generation', expiresAt: new Date(Date.now() + 60_000),
      })
      if (hold.outcome !== 'created') throw new Error('expected hold')
      const expiry = await repo.checkAndHandleSubscriptionExpiry(id)
      expect(expiry.credits).toMatchObject({ tier: 'free', balance: 20, monthlyLimit: 4 })
      const reset = await repo.atomicMonthlyReset(id, 'premium', due)
      expect(reset.credits).toMatchObject({ balance: 20, monthlyLimit: 0 })
      await repo.releaseReservationV2(id, hold.reservation.id)
    })
    expect(await new DrizzleCreditRepository(ctx.db).getUserCredits(id)).toMatchObject({ balance: 4, bonusCredits: 10 })
  })

  it.each([[100, 0, 0], [3, 10, 3]])('caps %i at %i without refilling', async (balance, cap, expected) => {
    await seed(balance, 6, 'premium')
    const getDowngradeBalanceCap = vi.fn(() => cap)
    const repo = new DrizzleCreditRepository(ctx.db, { getDowngradeBalanceCap })
    const result = await repo.checkAndHandleSubscriptionExpiry(id)
    expect(result.credits).toMatchObject({ tier: 'free', balance: expected, monthlyLimit: cap, bonusCredits: 6 })
    await repo.checkAndHandleSubscriptionExpiry(id)
    expect(getDowngradeBalanceCap).toHaveBeenCalledTimes(1)
  })

  it.each([{ balance: -1 }, { balance: 1, monthlyLimit: 0.001 }])('rejects invalid reset %j', async decision => {
    await seed()
    const before = await snapshot()
    const repo = new DrizzleCreditRepository(ctx.db, { resolveMonthlyReset: () => decision })
    await expect(repo.atomicMonthlyReset(id, 'free', due)).rejects.toMatchObject({ code: CreditErrorCode.INVALID_AMOUNT })
    expect(await snapshot()).toEqual(before)
  })

  it('rolls back a thrown resolver and an invalid cap', async () => {
    await seed(100, 0, 'premium')
    const before = await snapshot()
    const repo = new DrizzleCreditRepository(ctx.db, {
      resolveMonthlyReset: () => { throw new Error('policy failed') },
      getDowngradeBalanceCap: () => -1,
    })
    await expect(repo.atomicMonthlyReset(id, 'premium', due)).rejects.toThrow('policy failed')
    await expect(repo.checkAndHandleSubscriptionExpiry(id)).rejects.toMatchObject({ code: CreditErrorCode.INVALID_AMOUNT })
    expect(await snapshot()).toEqual(before)
    expect(await countJournal(ctx.pool, id)).toBe(0)
  })

  it('uses configured allowances without options', async () => {
    await seed(100, 0, 'premium')
    const repo = createDrizzleCreditRepository(ctx.db)
    expect((await repo.checkAndHandleSubscriptionExpiry(id)).credits).toMatchObject({ balance: 25, monthlyLimit: 25 })
    await repo.deductCreditsAtomic(id, 10)
    expect((await repo.atomicMonthlyReset(id, 'free', due)).credits.balance).toBe(25)
  })

  it('skips stale, invalid and future expectations before calling the policy', async () => {
    await seed()
    const resolveMonthlyReset = vi.fn(() => ({ balance: 1 }))
    const repo = new DrizzleCreditRepository(ctx.db, { resolveMonthlyReset })
    const future = new Date(Date.now() + 60_000)
    await repo.atomicMonthlyReset(id, 'free', new Date(due.getTime() - 1))
    await repo.atomicMonthlyReset(id, 'free', 'invalid')
    await repo.updateUserCredits(id, { monthlyResetAt: future.toISOString() })
    await repo.atomicMonthlyReset(id, 'free', future)
    expect(resolveMonthlyReset).not.toHaveBeenCalled()
  })

  it('supports the previous schema without policies', async () => {
    await expect(ctx.db.transaction(async tx => {
      await tx.execute(sql`ALTER TABLE credit_balances DROP COLUMN expired_backing`)
      const repo = new DrizzleCreditRepository(tx)
      await repo.initializeUserCredits(id, 'premium', 100)
      await repo.updateUserCredits(id, {
        monthlyResetAt: due.toISOString(),
        subscriptionExpiresAt: due.toISOString(),
      })
      expect((await repo.checkAndHandleSubscriptionExpiry(id)).credits.balance).toBe(25)
      expect((await repo.atomicMonthlyReset(id, 'free', due)).wasReset).toBe(true)
      expect((await repo.getUserCredits(id))?.balance).toBe(25)
      throw new Error('restore schema')
    })).rejects.toThrow('restore schema')
  })

  for (const scenario of SCENARIOS) {
    it(scenario.name, async () => {
      const problems = await checkScenario(
        scenario,
        options => createDrizzleCreditRepository(ctx.db, { resolveMonthlyReset: () => null, ...options }),
        newUserId
      )
      expect(problems).toEqual([])
    })
  }
})
