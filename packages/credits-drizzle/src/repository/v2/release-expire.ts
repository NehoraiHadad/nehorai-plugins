import { withLots, type LotWriter } from '../lots.js'
import { and, eq, lte } from 'drizzle-orm'
import {
  type LotLedgerOptions,
  getOperationLabel,
  planLotRemoval,
  sumAmounts,
  reservationJournalKey,
  type ExpireOutcome,
  type ExpireReservationV2Options,
  type ReleaseOutcome,
  type PortableReservation,
  type PortableUserCredits,
  type ReservationTransitionOptions,
} from '@nehorai/credits'
import { creditBalances, creditReservations } from '../../schema/index.js'
import type { DrizzleLikeDB } from '../db.js'
import {
  assertTrustworthyReservation,
  balanceAfter,
  invariantViolation,
  lockTransition,
  publicReservation,
  readReservation,
  releaseHold,
  terminalStatusOf,
  writeTransitionJournal,
} from './shared.js'

/**
 * Hand a hold back unspent. Same shape as commit: lock, CAS, balance, journal.
 *
 * A release that loses to a concurrent commit reports `already_terminal` with
 * `terminalStatus: 'committed'` — it does not undo the commit and does not
 * pretend to have succeeded.
 */
export async function releaseReservationV2(
  db: DrizzleLikeDB,
  ledger: LotLedgerOptions,
  userId: string,
  reservationId: string,
  options?: ReservationTransitionOptions
): Promise<ReleaseOutcome> {
  return withLots(db, ledger, async (tx, lots) => {
    const { current, locked } = await lockTransition(tx, userId, reservationId, !!lots)
    if (!locked) return { outcome: 'not_found', reservationId }

    // A corrupt stored amount cannot be handed back any more safely than it can
    // be spent: `reserved - (-10)` manufactures coverage nothing ever paid for.
    // An unbacked row is worse — handing back a hold that was never placed
    // subtracts another reservation's coverage from `reserved` and hands those
    // credits to this caller. Ahead of the terminal exit, so neither is ever
    // reported as a successful no-op. See the note in `commit.ts`.
    assertTrustworthyReservation(locked, 'release')

    if (locked.status !== 'reserved') {
      return {
        outcome: 'already_terminal',
        reservation: publicReservation(locked),
        terminalStatus: terminalStatusOf(locked, 'release'),
      }
    }

    const casRows = await tx
      .update(creditReservations)
      .set({ status: 'released', completedAt: new Date() })
      .where(
        and(
          eq(creditReservations.userId, userId),
          eq(creditReservations.id, reservationId),
          eq(creditReservations.status, 'reserved')
        )
      )
      .returning()

    if (!casRows[0]) return terminalFallback(tx, userId, reservationId)

    const journalEntryId = await finishUnspentTransition(tx, {
      lots,
      userId,
      reservationId,
      amount: locked.amount,
      hold: locked,
      current,
      operationType: locked.operationType,
      source: 'operation_release',
      transition: 'release',
      verb: 'Released',
      options,
    })

    return {
      outcome: 'released',
      reservation: {
        ...publicReservation(locked),
        status: 'released',
        completedAt: new Date().toISOString(),
      },
      amount: locked.amount,
      journalEntryId,
    }
  })
}

/**
 * Expire a hold whose deadline has passed.
 *
 * The deadline is part of the CAS predicate, so the sweep can never expire a
 * reservation that is still legitimately in flight, and it is one transaction
 * end to end — never "release, then overwrite the status to expired".
 */
export async function expireReservationV2(
  db: DrizzleLikeDB,
  ledger: LotLedgerOptions,
  userId: string,
  reservationId: string,
  options?: ExpireReservationV2Options
): Promise<ExpireOutcome> {
  const asOf = options?.asOf ?? new Date()
  return withLots(db, ledger, async (tx, lots) => {
    const { current, locked } = await lockTransition(tx, userId, reservationId, !!lots)
    if (!locked) return { outcome: 'not_found', reservationId }

    // Ahead of both early exits: `not_due` is also a success outcome, and a
    // sweep that reports "nothing to do here" over an unusable, corrupt or
    // unbacked row hides it until its expiry passes.
    assertTrustworthyReservation(locked, 'expire')

    if (locked.status !== 'reserved') {
      return {
        outcome: 'already_terminal',
        reservation: publicReservation(locked),
        terminalStatus: terminalStatusOf(locked, 'expire'),
      }
    }
    if (new Date(locked.expiresAt) > asOf) {
      return { outcome: 'not_due', reservation: publicReservation(locked) }
    }

    const casRows = await tx
      .update(creditReservations)
      .set({ status: 'expired', completedAt: new Date() })
      .where(
        and(
          eq(creditReservations.userId, userId),
          eq(creditReservations.id, reservationId),
          eq(creditReservations.status, 'reserved'),
          lte(creditReservations.expiresAt, asOf)
        )
      )
      .returning()

    if (!casRows[0]) {
      const current = await readReservation(tx, userId, reservationId)
      if (!current) return { outcome: 'not_found', reservationId }
      if (current.status === 'reserved') return { outcome: 'not_due', reservation: current }
      return {
        outcome: 'already_terminal',
        reservation: current,
        terminalStatus: terminalStatusOf(current, 'expire'),
      }
    }

    const journalEntryId = await finishUnspentTransition(tx, {
      lots,
      userId,
      reservationId,
      amount: locked.amount,
      hold: locked,
      current,
      operationType: locked.operationType,
      source: 'reservation_expired',
      transition: 'expire',
      verb: 'Expired',
      options,
    })

    return {
      outcome: 'expired',
      reservation: {
        ...publicReservation(locked),
        status: 'expired',
        completedAt: new Date().toISOString(),
      },
      amount: locked.amount,
      journalEntryId,
    }
  })
}

async function terminalFallback(
  tx: DrizzleLikeDB,
  userId: string,
  reservationId: string
): Promise<ReleaseOutcome> {
  const current = await readReservation(tx, userId, reservationId)
  if (!current) return { outcome: 'not_found', reservationId }
  return {
    outcome: 'already_terminal',
    reservation: current,
    terminalStatus: terminalStatusOf(current, 'release'),
  }
}

interface UnspentTransition {
  lots?: LotWriter
  hold: PortableReservation
  current: PortableUserCredits | null
  userId: string
  reservationId: string
  amount: number
  operationType: string
  source: 'operation_release' | 'reservation_expired'
  transition: 'release' | 'expire'
  verb: string
  options?: ReservationTransitionOptions
}

/**
 * Drop the hold and journal it.
 *
 * The journal amount is zero because the hold was never spent. Its expired
 * backing leaves the balance and the original hold size stays in metadata.
 */
async function finishUnspentTransition(
  tx: DrizzleLikeDB,
  input: UnspentTransition
): Promise<string> {
  const after = await releaseHold(tx, input.hold, input.current)
  if (!after) {
    // `releaseHold` refuses when `reserved` does not cover the hold, so that
    // handing this one back cannot manufacture availability other holds never
    // paid for. Distinguish that from a missing user before reporting.
    throw await explainFailedRelease(tx, input.userId, input.reservationId, input.amount)
  }
  if (input.current) {
    const used = sumAmounts(input.current.balance, -after.balance)
    await input.lots?.change(input.current, `${input.transition}Reservation`, plan => planLotRemoval(plan, {
      bucket: 'balance', portion: 'backing', credits: used, kind: 'expire',
      reason: input.transition, ref: input.reservationId,
    }))
  }
  return writeTransitionJournal(tx, {
    userId: input.userId,
    operation: `${input.transition}Reservation`,
    entryType: 'credit',
    amount: 0,
    balanceAfter: after.total,
    source: input.source,
    reservationId: input.reservationId,
    description:
      input.options?.description ??
      `${input.verb} ${input.amount} reserved credits for ${getOperationLabel(input.operationType)}`,
    // Deterministic fields last: they carry the identity of the event that the
    // journal collision check verifies, and caller metadata must not shadow it.
    metadata: {
      ...input.options?.metadata,
      operationType: input.operationType,
      amount: input.amount,
    },
    idempotencyKey: reservationJournalKey(input.reservationId, input.transition),
  })
}

/** Say whether a refused hand-back was a missing row or a broken invariant. */
async function explainFailedRelease(
  tx: DrizzleLikeDB,
  userId: string,
  reservationId: string,
  amount: number
): Promise<Error> {
  const rows = await tx
    .select()
    .from(creditBalances)
    .where(eq(creditBalances.userId, userId))
    .limit(1)

  const row = rows[0]
  if (!row) {
    return invariantViolation(userId, reservationId, amount, 'balance row is missing')
  }
  return invariantViolation(
    userId,
    reservationId,
    amount,
    `reserved (${balanceAfter(row).reserved}) is less than the hold being returned (${amount})`
  )
}
