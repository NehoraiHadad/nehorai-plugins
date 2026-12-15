import { afterAll, beforeAll, expect, it } from 'vitest'
import { createDrizzleCreditRepository } from '../../src/index.js'
import {
  describeIntegration,
  newUserId,
  seedBalance,
  type TestDatabase,
} from '../helpers/database.js'
import { setupLotDatabase, teardownLotDatabase } from '../helpers/lot-database.js'

describeIntegration('Postgres lot ownership', () => {
  let ctx: TestDatabase
  const create = () => createDrizzleCreditRepository(ctx.db, { lotLedger: 'on' })

  beforeAll(async () => {
    ctx = await setupLotDatabase()
  })
  afterAll(() => teardownLotDatabase(ctx))

  const pack = (userId: string, paymentRef: string) => ({ userId, amount: 10, description: 'pack', paymentRef })
  const refund = (userId: string, lotId: string) => ({
    userId,
    lotId,
    kind: 'refund' as const,
    reversalKey: 'refund',
    refundMicros: 1000,
  })

  it('retires stale attribution before enabling lots again', async () => {
    const userId = newUserId()
    const repo = create()
    await repo.initializeUserCredits(userId, 'free', 0)
    await repo.addCreditsV2(pack(userId, 'A'))
    const a = (await repo.getPurchaseLot(userId, 'A'))!
    const plain = createDrizzleCreditRepository(ctx.db)
    await plain.deductCreditsAtomic(userId, 10)
    await plain.addCreditsV2(pack(userId, 'B'))
    // Even an explicit backfill sees no gap. Stop writers and discard stale attribution.
    expect((await repo.backfillLots(userId))!.open[0].id).toBe(a.id)
    await ctx.pool.query('delete from credit_lot_ledgers where user_id=$1', [userId])
    const rebuilt = await repo.backfillLots(userId)
    expect(rebuilt!.open).toMatchObject([{ funding: 'unknown', spendable: 10 }])
    expect(await repo.reverseLot(refund(userId, a.id))).toEqual({ outcome: 'not_found', lotId: a.id })
    expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(10)
    expect((await repo.getLotLedger(userId))!.state).toEqual(rebuilt)
    expect(await repo.getPurchaseLot(userId, 'B')).toBeNull()
  })

  it('ties lot ownership to the balance while preserving payment replay until its transaction is removed', async () => {
    const userId = newUserId()
    const repo = create()
    const input = pack(userId, 'recreate')
    await repo.initializeUserCredits(userId, 'free', 0)
    await repo.addCreditsV2(input)
    const old = (await repo.getPurchaseLot(userId, input.paymentRef))!
    await repo.reverseLot(refund(userId, old.id))
    await ctx.pool.query('delete from credit_balances where user_id=$1', [userId])
    await repo.initializeUserCredits(userId, 'free', 0)
    expect((await repo.addCreditsV2(input)).outcome).toBe('replayed')
    expect(await repo.getLotHeader(userId, old.id)).toBeNull()
    await ctx.pool.query('delete from credit_plugin_transactions where user_id=$1', [userId])
    await ctx.pool.query('delete from credit_journal_entries where user_id=$1', [userId])
    expect((await repo.addCreditsV2(input)).outcome).toBe('created')
    const fresh = (await repo.getPurchaseLot(userId, input.paymentRef))!
    expect(fresh.id).not.toBe(old.id)
    expect(await repo.reverseLot(refund(userId, fresh.id))).toMatchObject({
      outcome: 'reversed',
      creditsRemoved: 10,
    })
  })

  const cycle = (userId: string, grantKey: string, period = 0) => ({
    userId,
    grantKey,
    tier: 'premium',
    credits: 10,
    order: { sequence: 1, period },
    monthlyResetAt: new Date(),
    subscriptionExpiresAt: new Date(),
    description: 'cycle',
    lot: { funding: 'paid' as const, valueMicros: 1000, feeMicros: 100 },
  })

  it('finds the exact cycle even after closure and keeps pack and grant references separate', async () => {
    const userId = newUserId()
    const repo = create()
    const first = cycle(userId, 'same')
    await repo.initializeUserCredits(userId, 'free', 0)
    await repo.addCreditsV2(pack(userId, 'same'))
    expect(await repo.grantSubscriptionCycle(first)).toBe('granted')
    const lot = (await repo.getSubscriptionLot(userId, first.grantKey))!
    expect(lot).toMatchObject({
      funding: 'paid',
      valueMicros: 1000,
      feeMicros: 100,
      sourceType: 'subscription_cycle',
      sourceRef: 'same',
    })
    expect((await repo.getPurchaseLot(userId, 'same'))!.id).not.toBe(lot.id)
    expect(await repo.getSubscriptionLot(newUserId(), first.grantKey)).toBeNull()
    await repo.deductCreditsAtomic(userId, 3)
    expect(await repo.reverseLot(refund(userId, lot.id))).toMatchObject({
      creditsRemoved: 7,
      event: { valueMicros: 700, feeMicros: 70, reversal: { uncollectedCredits: 3 } },
    })
    expect(await repo.getUserCredits(userId)).toMatchObject({ balance: 0, bonusCredits: 10 })
    expect(await repo.grantSubscriptionCycle(first)).toBe('granted')
    expect(await repo.getSubscriptionLot(userId, first.grantKey)).toMatchObject({
      id: lot.id,
      closedAt: expect.any(String),
    })
  })

  it('keeps grant keys per user even with custom lot metadata, replacement and zero grants', async () => {
    const repo = create()
    for (const userId of [newUserId(), newUserId()]) {
      await seedBalance(ctx.pool, userId, { balance: 5, bonusCredits: 4 })
      const first = cycle(userId, 'shared')
      await repo.grantSubscriptionCycle({
        ...first,
        lot: { ...first.lot, sourceRef: 'custom', sourceType: 'subscription_upgrade' },
      })
      await repo.grantSubscriptionCycle({ ...cycle(userId, 'next', 1), lot: undefined })
      const old = (await repo.getSubscriptionLot(userId, 'shared'))!
      expect(old).toMatchObject({
        sourceRef: 'custom',
        sourceType: 'subscription_upgrade',
        closedAt: expect.any(String),
      })
      expect(await repo.reverseLot(refund(userId, old.id))).toMatchObject({ creditsRemoved: 0 })
      expect(await repo.getSubscriptionLot(userId, 'next')).toMatchObject({ funding: 'unknown' })
      expect((await repo.getUserCredits(userId))!.balance).toBe(10)
      expect(await repo.grantSubscriptionCycle({ ...cycle(userId, 'zero', 2), credits: 0 })).toBe('granted')
      expect(await repo.getSubscriptionLot(userId, 'zero')).toBeNull()
    }
  })

  it('validates grant valuations with lots on or off before moving credits', async () => {
    const userId = newUserId()
    await seedBalance(ctx.pool, userId, { balance: 5 })
    for (const repo of [create(), createDrizzleCreditRepository(ctx.db)]) {
      await expect(
        repo.grantSubscriptionCycle({ ...cycle(userId, 'bad'), lot: { funding: 'paid' } })
      ).rejects.toMatchObject({ code: 'INVALID_AMOUNT' })
      expect((await repo.getUserCredits(userId))!.balance).toBe(5)
    }
  })

  it('a released hold needs a fresh recovery key', async () => {
    const userId = newUserId()
    const repo = create()
    await repo.initializeUserCredits(userId, 'free', 0)
    await repo.addCreditsV2(pack(userId, 'held'))
    const input = refund(userId, (await repo.getPurchaseLot(userId, 'held'))!.id)
    const held = await repo.reserveCreditsV2({
      userId,
      amount: 4,
      operationType: 'story_generation',
      expiresAt: new Date(),
    })
    if (held.outcome !== 'created') throw Error('Missing hold')
    expect(await repo.reverseLot(input)).toMatchObject({ creditsRemoved: 6 })
    await repo.releaseReservationV2(userId, held.reservation.id)
    expect(await repo.reverseLot(input)).toMatchObject({ outcome: 'replayed' })
    expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(4)
    expect(
      await repo.reverseLot({ ...input, reversalKey: 'follow-up', refundMicros: 0, credits: 4 })
    ).toMatchObject({ creditsRemoved: 4 })
  })

  it('deduct and recredit can fill all 100 slots', async () => {
    const userId = newUserId()
    const repo = create()
    await repo.initializeUserCredits(userId, 'free', 100)
    for (let i = 0; i < 100; i++) {
      await repo.deductCreditsAtomic(userId, 1)
      await repo.addCreditsV2({ userId, amount: 1, description: 'operation failed' })
    }
    expect((await repo.getLotLedger(userId))!.state!.open).toHaveLength(100)
    const paid = { ...pack(userId, 'paid'), options: { lot: { funding: 'paid' as const, valueMicros: 1000 } } }
    await expect(repo.addCreditsV2(paid)).rejects.toMatchObject({ code: 'LOT_LIMIT_EXCEEDED' })
    expect(await repo.getPurchaseLot(userId, 'paid')).toBeNull()
  })
})
