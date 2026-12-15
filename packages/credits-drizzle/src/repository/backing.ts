import { and, eq, getTableColumns, sql } from 'drizzle-orm'
import {
  allocateExpiredBacking,
  type ExpiredBackingFields,
  type PortableUserCredits,
} from '@nehorai/credits'
import { creditBalances, creditReservations } from '../schema/index.js'
import type { DrizzleLikeDB } from './db.js'
import { toReservation } from './mappers.js'

// A missing key reads as null on pre-policy installations. Even a worker
// without callbacks must honour marks left by a policy-enabled worker.
export const balanceFields = {
  ...getTableColumns(creditBalances),
  expiredBacking: sql<ExpiredBackingFields | null>`to_jsonb(credit_balances) -> 'expired_backing'`,
}

// Call under the balance lock. A transition locks its reservation first and
// then the balance, so read the committed holds here without locking them.
export async function backingForTarget(
  tx: DrizzleLikeDB,
  current: PortableUserCredits,
  total: number,
  policy: boolean
): Promise<ExpiredBackingFields | null | undefined> {
  if (!policy && !current.expiredHoldBacking) return undefined
  if (!total) return current.expiredHoldBacking ? null : undefined
  const rows = await tx
    .select()
    .from(creditReservations)
    .where(and(eq(creditReservations.userId, current.userId), eq(creditReservations.status, 'reserved')))
  const { frontier } = allocateExpiredBacking(rows.map(toReservation), total)
  return { expiredHoldBacking: total, expiredBackingFrontier: frontier }
}

export function remainingBacking(current: PortableUserCredits, remaining: number) {
  if (!current.expiredHoldBacking) return undefined
  return remaining > 0
    ? { expiredHoldBacking: remaining, expiredBackingFrontier: current.expiredBackingFrontier }
    : null
}
