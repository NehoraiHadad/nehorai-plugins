import { and, eq } from 'drizzle-orm'
import {
  allocateExpiredBacking,
  type ExpiredBackingFields,
  type PortableUserCredits,
} from '@nehorai/credits'
import { creditReservations } from '../schema/index.js'
import type { DrizzleLikeDB } from './db.js'
import { toReservation } from './mappers.js'

export async function backingForTarget(
  tx: DrizzleLikeDB,
  userId: string,
  total: number
): Promise<ExpiredBackingFields | null> {
  if (!total) return null
  const rows = await tx
    .select()
    .from(creditReservations)
    .where(and(eq(creditReservations.userId, userId), eq(creditReservations.status, 'reserved')))
  const { frontier } = allocateExpiredBacking(rows.map(toReservation), total)
  return { expiredHoldBacking: total, expiredBackingFrontier: frontier }
}

export function remainingBacking(current: PortableUserCredits, remaining: number) {
  return remaining > 0
    ? { expiredHoldBacking: remaining, expiredBackingFrontier: current.expiredBackingFrontier }
    : null
}
