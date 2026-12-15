import { and, eq, getTableColumns, sql } from 'drizzle-orm'
import { jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import type {
  LotEvent,
  LotHeader,
  LotLedgerState,
  LotLedgerView,
  LotPlan,
  PortableReservation,
} from '@nehorai/credits'
import { creditBalances, creditReservations } from '../schema/index.js'
import type { DrizzleLikeDB } from './db.js'

// Separate tables keep the existing schema usable without the optional migration.
const ledgers = pgTable('credit_lot_ledgers', {
  userId: uuid('user_id').primaryKey(),
  state: jsonb('state').$type<LotLedgerState>().notNull(),
})
const headers = pgTable('credit_lots', {
  userId: uuid('user_id').notNull(),
  lotId: text('lot_id').notNull(),
  paymentRef: text('payment_ref'),
  grantKey: text('grant_key'),
  header: jsonb('header').$type<LotHeader>().notNull(),
})
const events = pgTable('credit_lot_events', {
  userId: uuid('user_id').notNull(),
  key: text('event_key').notNull(),
  event: jsonb('event').$type<LotEvent>().notNull(),
})
export const draws = pgTable('credit_lot_draws', {
  reservationId: uuid('reservation_id').primaryKey(),
  details: jsonb('details').$type<Pick<PortableReservation, 'lotDraws' | 'lotTotals'>>().notNull(),
})

export function reservationColumns(enabled: boolean) {
  return enabled
    ? {
        ...getTableColumns(creditReservations),
        details: sql`(select details from credit_lot_draws where reservation_id = ${creditReservations.id})`,
      }
    : getTableColumns(creditReservations)
}

export async function ledger(db: DrizzleLikeDB, userId: string): Promise<LotLedgerView | null> {
  const [row] = await db
    .select({ state: ledgers.state })
    .from(creditBalances)
    .leftJoin(ledgers, eq(ledgers.userId, creditBalances.userId))
    .where(eq(creditBalances.userId, userId))
  return row ?? null
}

export async function header(
  db: DrizzleLikeDB,
  userId: string,
  id: string,
  by: 'lotId' | 'paymentRef' | 'grantKey' = 'lotId'
): Promise<LotHeader | null> {
  const [row] = await db
    .select()
    .from(headers)
    .where(and(eq(headers.userId, userId), eq(headers[by], id)))
  return row?.header ?? null
}

export async function event(db: DrizzleLikeDB, userId: string, key: string): Promise<LotEvent | null> {
  const [row] = await db
    .select()
    .from(events)
    .where(and(eq(events.userId, userId), eq(events.key, key)))
  return row?.event ?? null
}

export type LotReference = { paymentRef: string } | { grantKey: string }

export async function savePlan(
  tx: DrizzleLikeDB,
  userId: string,
  plan: LotPlan,
  grant?: { id: string; reference: LotReference }
) {
  const { state, opened, closed } = plan
  await tx.insert(ledgers).values({ userId, state }).onConflictDoUpdate({ target: ledgers.userId, set: { state } })
  if (opened.length) {
    await tx.insert(headers).values(
      opened.map((header) => ({
        userId,
        lotId: header.id,
        header,
        ...(grant?.id === header.id ? grant.reference : {}),
      }))
    )
  }
  for (const closing of closed) {
    const [row] = await tx
      .update(headers)
      .set({ header: sql`${headers.header} || ${JSON.stringify(closing)}::jsonb` })
      .where(and(eq(headers.userId, userId), eq(headers.lotId, closing.id)))
      .returning({ id: headers.lotId })
    if (!row) throw new Error('Missing credit lot header')
  }
  if (plan.events.length) {
    await tx.insert(events).values(plan.events.map((event) => ({ userId, key: event.key, event })))
  }
}
