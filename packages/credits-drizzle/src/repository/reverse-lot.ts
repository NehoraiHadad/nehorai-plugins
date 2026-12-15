import { eq } from 'drizzle-orm'
import {
  assertValidIdempotencyKey,
  planLotReverse,
  sumAmounts,
  type LotLedgerOptions,
  type ReverseLotInput,
  type ReverseLotOutcome,
} from '@nehorai/credits'
import { creditBalances, creditJournalEntries } from '../schema/index.js'
import type { DrizzleLikeDB } from './db.js'
import { lockUserCreditsIfPresent } from './ensure-user.js'
import { event, header } from './lot-storage.js'
import { requireLots, withLots } from './lots.js'

export async function reverseLot(
  db: DrizzleLikeDB,
  options: LotLedgerOptions,
  input: ReverseLotInput
): Promise<ReverseLotOutcome> {
  requireLots(options)
  const { userId, lotId, kind, reversalKey } = input
  assertValidIdempotencyKey(reversalKey ?? '', { userId })
  const key = `reversal:${reversalKey}`
  return withLots(db, options, async (tx, lots) => {
    const current = await lockUserCreditsIfPresent(tx, userId)
    const previous = await event(tx, userId, key)
    if (previous) {
      if (previous.lotId !== lotId) return { outcome: 'conflict', event: previous, mismatch: 'lotId' }
      if (previous.kind !== kind) return { outcome: 'conflict', event: previous, mismatch: 'kind' }
      return { outcome: 'replayed', event: previous }
    }
    if (!current) return { outcome: 'not_found', lotId }

    const { balance, bonusCredits, reserved } = current
    const stored = await header(tx, userId, lotId)
    const reversal = planLotReverse(await lots!.start(current), {
      lotId,
      key,
      kind,
      refundMicros: input.refundMicros,
      chargebackFeeMicros: input.chargebackFeeMicros,
      credits: input.credits,
      available: sumAmounts(balance, bonusCredits, -reserved),
      closedLot: stored?.closedAt ? stored : undefined,
    })
    if (!reversal) return { outcome: 'not_found', lotId }
    const { removed, plan, event: recorded } = reversal
    const next = sumAmounts(balance, -removed.balance)
    const bonus = sumAmounts(bonusCredits, -removed.bonus)
    await tx
      .update(creditBalances)
      .set({
        balance: String(next),
        bonusCredits: String(bonus),
        updatedAt: new Date(),
      })
      .where(eq(creditBalances.userId, userId))
    await lots!.finish(userId, 'reverseLot', plan)
    const [line] = await tx
      .insert(creditJournalEntries)
      .values({
        userId,
        entryType: 'debit',
        amount: String(recorded.credits),
        balanceAfter: String(sumAmounts(next, bonus)),
        source: 'refund',
        referenceId: reversalKey,
        referenceType: 'adjustment',
        description: input.description ?? `Lot ${kind}: ${lotId}`,
        metadata: { ...input.metadata, lotId, kind, reversal: recorded.reversal },
      })
      .returning({ id: creditJournalEntries.id })
    return { outcome: 'reversed', event: recorded, creditsRemoved: recorded.credits, journalEntryId: line.id }
  })
}
