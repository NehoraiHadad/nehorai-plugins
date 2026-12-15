import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { CreditsService, lotSums, supportsLots, type LotDriftReport } from '@nehorai/credits'
import { lotContract } from '../../../credits/__tests__/helpers/lot-contract.js'
import { checkLotValue } from '../../../credits/__tests__/helpers/lot-value.js'
import { createDrizzleCreditRepository } from '../../src/index.js'
import {
  describeIntegration,
  setupDatabase,
  teardownDatabase,
  newUserId,
  seedBalance,
  type TestDatabase,
} from '../helpers/database.js'

const migration = readFileSync(new URL('../../sql/0001_credit_lots.sql', import.meta.url), 'utf8')

describeIntegration('Postgres lots', () => {
  let ctx: TestDatabase
  const reports: LotDriftReport[] = []
  const create = () =>
    createDrizzleCreditRepository(ctx.db, { lotLedger: 'on', onLotDrift: (report) => reports.push(report) })

  beforeAll(async () => {
    ctx = await setupDatabase()
    await ctx.pool.query(migration)
  })
  afterAll(async () => {
    await ctx.pool.query(
      'drop table if exists credit_lot_ledgers, credit_lots, credit_lot_events, credit_lot_draws'
    )
    await teardownDatabase(ctx)
  })
  async function events(userId: string) {
    const result = await ctx.pool.query(
      'select event from credit_lot_events where user_id=$1 order by event_key',
      [userId]
    )
    return result.rows.map((row) => row.event)
  }

  lotContract({
    create,
    purchase: (repo, input) => repo.addCreditsV2(input),
    events: (_, userId) => events(userId),
    async checkValue(repo, userId) {
      const headers = await ctx.pool.query('select header from credit_lots where user_id=$1', [userId])
      const draws = await ctx.pool.query(
        'select details from credit_lot_draws d join credit_reservations r on d.reservation_id=r.id where r.user_id=$1',
        [userId]
      )
      checkLotValue(
        (await repo.getLotLedger(userId))!.state!,
        headers.rows.map((row) => row.header),
        draws.rows.flatMap((row) => row.details.lotDraws),
        await events(userId)
      )
    },
  })

  it('keeps the optional tables private, including under Supabase default privileges', async () => {
    const { rows } = await ctx.pool.query(`
      select relrowsecurity, exists (
        select 1 from aclexplode(coalesce(relacl, acldefault('r', relowner))) a
        left join pg_roles r on r.oid = a.grantee
        where a.grantee = 0 or r.rolname in ('anon', 'authenticated')
      ) as exposed
      from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
        and relname in ('credit_lot_ledgers', 'credit_lots', 'credit_lot_events', 'credit_lot_draws')`)
    expect(rows).toHaveLength(4)
    for (const row of rows) expect(row).toEqual({ relrowsecurity: true, exposed: false })
  })

  it('rolls back rather than writing an unrepresentable account or a partial ledger', async () => {
    const userId = newUserId()
    const repo = create()
    await seedBalance(ctx.pool, userId, { balance: -1 })
    await expect(repo.backfillLots(userId)).rejects.toMatchObject({ code: 'INVALID_AMOUNT' })
    expect(await repo.getLotLedger(userId)).toEqual({ state: null })
    await createDrizzleCreditRepository(ctx.db).updateUserCredits(userId, { balance: 5 })
    await repo.backfillLots(userId)
    await expect(repo.updateUserCredits(userId, { bonusCredits: -1 })).rejects.toMatchObject({
      code: 'INVALID_AMOUNT',
    })
    expect(await repo.getUserCredits(userId)).toMatchObject({ balance: 5, bonusCredits: 0 })
    await ctx.db.transaction(async (tx) => {
      const nested = createDrizzleCreditRepository(tx, { lotLedger: 'on', onLotDrift: () => {} })
      await expect(nested.backfillLots(userId)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })
    })
  })

  it('refuses a purchase past the lot limit without consuming its payment reference', async () => {
    const userId = newUserId()
    await seedBalance(ctx.pool, userId)
    const repo = create()
    for (let i = 0; i < 100; i++) {
      await repo.addCreditsV2({ userId, amount: 1, description: 'gift' })
    }
    const next = { userId, paymentRef: `payment:${userId}`, amount: 1, description: 'pack' }
    await expect(repo.addCreditsV2(next)).rejects.toMatchObject({ code: 'LOT_LIMIT_EXCEEDED' })
    expect(await repo.getPurchaseLot(userId, next.paymentRef)).toBeNull()
    expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(100)
    await repo.deductCreditsAtomic(userId, 1)
    expect((await repo.addCreditsV2(next)).outcome).toBe('created')
  })

  it('backfills both buckets and old backing once, without assigning legacy money to a purchase', async () => {
    const userId = newUserId()
    const plain = createDrizzleCreditRepository(ctx.db)
    const repo = create()
    expect(supportsLots(plain)).toBe(false)
    expect(supportsLots(repo)).toBe(true)
    expect(await repo.backfillLots(userId)).toBeNull()
    await plain.initializeUserCredits(userId, 'premium', 10, { signupBonus: 1 })
    const hold = await plain.reserveCreditsV2({
      userId,
      amount: 9,
      operationType: 'story_generation',
      expiresAt: new Date(),
    })
    if (hold.outcome !== 'created') throw Error('Missing hold')
    await plain.updateUserTier(userId, { tier: 'free', monthlyLimit: 2, balance: 2 })
    expect(await repo.getLotLedger(userId)).toEqual({ state: null })
    const first = await repo.backfillLots(userId)
    expect(await repo.backfillLots(userId)).toEqual(first)
    expect(lotSums(first!)).toEqual({ spendable: 2, backing: 6, bonus: 1 })
    for (const lot of first!.open) {
      expect(await repo.getLotHeader(userId, lot.id)).toMatchObject({
        funding: 'unknown',
        sourceType: 'legacy',
        sourceRef: null,
      })
    }
    await repo.releaseReservationV2(userId, hold.reservation.id)
    expect(lotSums((await repo.getLotLedger(userId))!.state!)).toEqual({ spendable: 2, backing: 0, bonus: 1 })
  })

  it('serializes a lazy first purchase with backfill and keeps the payment reference separate from legacy credits', async () => {
    const userId = newUserId()
    const repo = create()
    await seedBalance(ctx.pool, userId, { balance: 4, bonusCredits: 3 })
    const input = { userId, amount: 8, description: 'pack', paymentRef: `payment:${userId}` }
    const [a, b] = await Promise.all([
      repo.addCreditsV2(input),
      repo.addCreditsV2(input),
      repo.backfillLots(userId),
    ])
    expect([a.outcome, b.outcome].sort()).toEqual(['created', 'replayed'])
    const lot = (await repo.getPurchaseLot(userId, input.paymentRef))!
    expect(lot).toMatchObject({ sourceRef: input.paymentRef, granted: 8 })
    expect(await repo.getPurchaseLot(newUserId(), input.paymentRef)).toBeNull()
    expect((await repo.getLotLedger(userId))!.state!.open).toHaveLength(3)
    expect(await repo.reverseLot(refund(userId, lot.id))).toMatchObject({ creditsRemoved: 8 })
    expect(await repo.getUserCredits(userId)).toMatchObject({ balance: 4, bonusCredits: 3 })
    expect((await repo.getPurchaseLot(userId, input.paymentRef))?.closedAt).toBeDefined()
  })

  it('keeps the grant, header and reversal in the caller transaction and rolls back a failed savepoint', async () => {
    const userId = newUserId()
    const paymentKey = `payment:${userId}`
    await seedBalance(ctx.pool, userId)
    await expect(
      ctx.db.transaction(async (tx) => {
        const repo = createDrizzleCreditRepository(tx, { lotLedger: 'on' })
        await new CreditsService(repo).addCredits(userId, 4, 'pack', paymentKey)
        const lot = (await repo.getPurchaseLot(userId, paymentKey))!
        const input = refund(userId, lot.id)
        // Fail the last insert after the balance, event and header have moved.
        await expect(repo.reverseLot({ ...input, metadata: { invalid: 1n } })).rejects.toThrow()
        expect(await repo.getUserCredits(userId)).toMatchObject({ bonusCredits: 4 })
        expect(await repo.reverseLot(input)).toMatchObject({ outcome: 'reversed', creditsRemoved: 4 })
        throw Error('caller rolls back')
      })
    ).rejects.toThrow('caller rolls back')
    const repo = create()
    expect(await repo.getPurchaseLot(userId, paymentKey)).toBeNull()
    expect(await repo.getLotLedger(userId)).toEqual({ state: null })
    expect(await repo.getJournalEntries({ userId })).toEqual([])
    expect(
      (await repo.addCreditsV2({ userId, amount: 4, description: 'pack', paymentRef: paymentKey })).outcome
    ).toBe('created')
    const lot = (await repo.getPurchaseLot(userId, paymentKey))!
    expect((await repo.reverseLot(refund(userId, lot.id))).outcome).toBe('reversed')
  })

  function refund(userId: string, lotId: string) {
    return { userId, lotId, kind: 'refund' as const, reversalKey: 'return', refundMicros: 1000 }
  }

  async function purchased() {
    const repo = create()
    const userId = newUserId()
    await repo.initializeUserCredits(userId, 'free', 0)
    const paymentRef = `payment:${userId}`
    await repo.addCreditsV2({ userId, paymentRef, amount: 10, description: 'pack' })
    const lot = (await repo.getPurchaseLot(userId, paymentRef))!
    return { userId, repo, input: refund(userId, lot.id) }
  }

  // Keep the first transaction open until a different connection is waiting for it.
  async function waitForContender(pid: number) {
    await expect
      .poll(
        async () => {
          const { rows } = await ctx.pool.query(
            'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
            [pid]
          )
          return rows.length
        },
        { timeout: 5000 }
      )
      .toBeGreaterThan(0)
  }

  for (const sameKey of [true, false]) {
    it(`serializes two reversals with ${sameKey ? 'the same key' : 'different keys'}`, async () => {
      const { userId, repo, input } = await purchased()
      let second!: ReturnType<typeof repo.reverseLot>
      await ctx.db.transaction(async (tx) => {
        const first = createDrizzleCreditRepository(tx, { lotLedger: 'on' })
        expect(await first.reverseLot({ ...input, credits: 7.25 })).toMatchObject({ creditsRemoved: 7.25 })
        const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`)
        second = repo.reverseLot({ ...input, credits: 7.25, reversalKey: sameKey ? input.reversalKey : 'another' })
        await waitForContender(Number(rows[0].pid))
      })
      expect(await second).toMatchObject(
        sameKey ? { outcome: 'replayed', event: { credits: 7.25 } } : { outcome: 'reversed', creditsRemoved: 2.75 }
      )
      expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(sameKey ? 2.75 : 0)
      expect(await repo.getJournalEntries({ userId, source: 'refund' })).toHaveLength(sameKey ? 1 : 2)
    })
  }

  it('a reversal waiting for a spend leaves a second purchase intact', async () => {
    const { userId, repo, input } = await purchased()
    const other = `other:${userId}`
    let reversing!: ReturnType<typeof repo.reverseLot>
    await ctx.db.transaction(async (tx) => {
      const first = createDrizzleCreditRepository(tx, { lotLedger: 'on' })
      await first.deductCreditsAtomic(userId, 6.75, { referenceId: 'spend', description: 'use' })
      await first.addCreditsV2({ userId, amount: 20, description: 'pack', paymentRef: other })
      const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`)
      reversing = repo.reverseLot(input)
      await waitForContender(Number(rows[0].pid))
    })
    expect(await reversing).toMatchObject({
      creditsRemoved: 3.25,
      event: { reversal: { uncollectedCredits: 6.75 } },
    })
    expect((await repo.getLotLedger(userId))!.state!.open).toMatchObject([
      { id: (await repo.getPurchaseLot(userId, other))!.id, spendable: 20 },
    ])
  })

  it('a refund racing commit preserves the hold and its draws on every replay', async () => {
    const { userId, repo, input } = await purchased()
    const request = {
      userId,
      amount: 4,
      operationType: 'story_generation' as const,
      expiresAt: new Date(),
      idempotencyKey: 'hold',
    }
    const held = await repo.reserveCreditsV2(request)
    if (held.outcome !== 'created') throw Error('Missing hold')
    const id = held.reservation.id
    const [refundResult, commit] = await Promise.all([
      repo.reverseLot(input),
      repo.commitReservationV2(userId, id),
    ])
    expect(refundResult).toMatchObject({ creditsRemoved: 6 })
    const expected = { reservation: { lotDraws: [{ lotId: input.lotId, credits: 4 }] } }
    expect(commit).toMatchObject(expected)
    expect(await repo.reserveCreditsV2(request)).toMatchObject(expected)
    expect(await repo.commitReservationV2(userId, id)).toMatchObject(expected)
    expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(0)
    expect((await repo.getLotLedger(userId))!.state!.open).toEqual([])
  })

  it('applies cycle grants, reset and expiry only to balance lots and reports drift after commit', async () => {
    const { userId, repo, input } = await purchased()
    const past = new Date(Date.now() - 10 * 86400000)
    await repo.grantSubscriptionCycle({
      userId,
      grantKey: 'cycle',
      order: { sequence: 1, period: 0 },
      tier: 'premium',
      credits: 100,
      monthlyResetAt: past,
      subscriptionExpiresAt: past,
      description: 'cycle',
    })
    expect((await repo.atomicMonthlyReset(userId, 'premium', past)).wasReset).toBe(true)
    expect(reports.filter((r) => r.userId === userId)).toMatchObject([{ anomalies: ['paid_tier_reset'] }])
    expect((await repo.checkAndHandleSubscriptionExpiry(userId)).wasDowngraded).toBe(true)
    const state = (await repo.getLotLedger(userId))!.state!
    expect(lotSums(state)).toEqual({ spendable: 25, backing: 0, bonus: 10 })
    expect(state.open.find((l) => l.id === input.lotId)?.spendable).toBe(10)
    await repo.updateUserCredits(userId, { balanceIncrement: 3 })
    expect(reports.filter((r) => r.userId === userId)[1].drift).toHaveLength(1)
  })
})
