import {
  CreditError,
  CreditErrorCode,
  assertValidBalanceTarget,
  finishLotPlan,
  lotSums,
  generateId,
  heldExpiredBacking,
  lotBucketsOf,
  planLotGrant,
  startLotPlan,
  type LotBuckets,
  type LotDriftReport,
  type LotLedgerOptions,
  type LotPlan,
  type PortableUserCredits,
} from '@nehorai/credits'
import { withTx, type DrizzleLikeDB } from './db.js'
import { lockUserCreditsIfPresent } from './ensure-user.js'
import { ledger, savePlan, type LotReference } from './lot-storage.js'

function buckets(account: PortableUserCredits) {
  const { balance, expiredHoldBacking, bonusCredits } = account
  assertValidBalanceTarget(balance, 'balance', { userId: account.userId })
  assertValidBalanceTarget(bonusCredits, 'bonusCredits', { userId: account.userId })
  return lotBucketsOf(balance, heldExpiredBacking(balance, expiredHoldBacking), bonusCredits)
}

// Each writer already holds the account lock. Check the plan against the actual
// row written by that writer before releasing the transaction or savepoint.
export class LotWriter {
  report?: LotDriftReport

  constructor(private readonly tx: DrizzleLikeDB) {}

  async start(account: PortableUserCredits) {
    const view = await ledger(this.tx, account.userId)
    if (!view) throw new Error('Missing lot account')
    return startLotPlan(view.state, buckets(account), {
      now: new Date().toISOString(),
      newLotId: generateId,
      opRef: `op:${generateId()}`,
      legacyGrantedAt: account.createdAt,
    })
  }

  async change(
    account: PortableUserCredits,
    operation: string,
    apply?: (plan: LotPlan, after: LotBuckets) => LotPlan,
    reference?: LotReference
  ) {
    const plan = await this.start(account)
    return this.finish(account.userId, operation, plan, apply, reference)
  }

  async finish(
    userId: string,
    operation: string,
    plan: LotPlan,
    apply?: (plan: LotPlan, after: LotBuckets) => LotPlan,
    reference?: LotReference
  ) {
    const account = await lockUserCreditsIfPresent(this.tx, userId)
    if (!account) throw new Error('Missing lot account')
    const after = buckets(account)
    const applied = apply ? apply(plan, after) : plan
    // Skip any legacy lots from start(). A zero-credit cycle opens no lot.
    const granted = applied.opened[plan.opened.length]
    const result = finishLotPlan(applied, after)
    const sums = lotSums(result.state)
    if (sums.spendable !== after.spendable || sums.backing !== after.backing || sums.bonus !== after.bonus) {
      throw new CreditError('Credit lots disagree with account', CreditErrorCode.DATABASE_ERROR, { userId })
    }
    await savePlan(this.tx, userId, result, reference && granted ? { id: granted.id, reference } : undefined)
    const { drift, anomalies } = result
    if (drift.length || anomalies.length) this.report = { userId, operation, drift, anomalies }
    return result
  }

  async seed(account: PortableUserCredits, sourceType: 'signup' | 'seed') {
    const before = { ...account, balance: 0, bonusCredits: 0 }
    await this.change(before, 'initializeUserCredits', (plan, after) => {
      const spec = { funding: 'free' } as const
      const base = planLotGrant(plan, { bucket: 'balance', credits: after.spendable, spec, sourceType })
      return planLotGrant(base, { bucket: 'bonus', credits: after.bonus, spec, sourceType })
    })
  }
}

export function requireLots(options: LotLedgerOptions) {
  if (options.lotLedger !== 'on') {
    throw new CreditError('Enable lotLedger to use credit lots', CreditErrorCode.UNSUPPORTED_OPERATION)
  }
}

export async function withLots<T>(
  db: DrizzleLikeDB,
  options: LotLedgerOptions,
  run: (tx: DrizzleLikeDB, lots?: LotWriter) => Promise<T>
): Promise<T> {
  if (options.lotLedger !== 'on') return withTx(db, run)
  // Drizzle transactions expose rollback. Their savepoint can succeed and
  // still be rolled back by the caller, so there is no post-commit hook.
  if (options.onLotDrift && 'rollback' in db) {
    throw new CreditError('onLotDrift needs a root database handle', CreditErrorCode.UNSUPPORTED_OPERATION)
  }
  let writer: LotWriter | undefined
  const result = await withTx(db, (tx) => {
    writer = new LotWriter(tx)
    return run(tx, writer)
  })
  if (writer?.report) {
    try {
      options.onLotDrift?.(writer.report)
    } catch {
      /* A metric cannot undo a commit. */
    }
  }
  return result
}
