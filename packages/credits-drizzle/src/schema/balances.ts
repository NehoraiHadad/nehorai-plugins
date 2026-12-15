import { jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import type { ExpiredBackingFields } from '@nehorai/credits'

function balanceColumns() {
  return {
    userId: uuid('user_id').primaryKey(),
    balance: numeric('balance', { precision: 12, scale: 2 }).notNull().default('0'),
    bonusCredits: numeric('bonus_credits', { precision: 12, scale: 2 }).notNull().default('0'),
    reserved: numeric('reserved', { precision: 12, scale: 2 }).notNull().default('0'),
    tier: text('tier').notNull().default('free'),
    monthlyLimit: numeric('monthly_limit', { precision: 12, scale: 2 }).notNull().default('0'),
    monthlyUsed: numeric('monthly_used', { precision: 12, scale: 2 }).notNull().default('0'),
    monthlyResetAt: timestamp('monthly_reset_at', { withTimezone: true }).notNull(),
    subscriptionExpiresAt: timestamp('subscription_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  }
}

// Drizzle includes even omitted columns in INSERT. Keep inserts compatible
// with databases that have not enabled policy-based hold accounting yet.
export const balanceInsertTable = pgTable('credit_balances', balanceColumns())

export const creditBalances = pgTable('credit_balances', {
  ...balanceColumns(),
  expiredBacking: jsonb('expired_backing').$type<ExpiredBackingFields>(),
})
