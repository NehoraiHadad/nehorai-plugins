import { FieldValue } from "firebase-admin/firestore";
import type { DocumentReference, Firestore } from "firebase-admin/firestore";
import type {
  PortableUserCredits,
  SubscriptionTier,
  CreditBalanceUpdate,
  InitializeUserCreditsOptions as CoreInitializeUserCreditsOptions,
  LotLedgerOptions,
  TierUpdateInput,
} from "@nehorai/credits";
import {
  getUserCreditsCollection,
  BALANCE_DOC_ID,
  getNextMonthStart,
} from "./shared.js";
import {
  assertRepresentableFields,
  assertRepresentableTierAmount,
  assertValidBalanceTarget,
  assertValidTierBalanceInput,
  heldExpiredBacking,
  isFreeTier,
  planBalanceCap,
  planBalanceTarget,
  planLotCap,
  planLotGrant,
  planLotReplace,
  signupJournalInput,
  sumAmounts,
  tierChangeJournalInput,
} from "@nehorai/credits";
import {
  grantRefusal,
  readStoredCredits,
  toPortableCredits,
  type FirestoreUserCredits,
  type GrantGuardOptions,
} from "./credits-doc.js";
import { planHoldBacking } from "./hold-backing.js";
import { createJournalEntryInTransaction } from "./journal.js";
import { assertValidBalanceUpdate } from "./validation.js";
import {
  LotDriftReporter,
  lotBucketsAfter,
  newLotOpRef,
  planFirestoreLots,
  writeLotPlan,
} from "./lots.js";

/**
 * Get user's credit balance
 */
export async function getUserCredits(
  db: Firestore,
  userId: string
): Promise<PortableUserCredits | null> {
  const creditsCol = getUserCreditsCollection(db, userId);
  const balanceDoc = await creditsCol.doc(BALANCE_DOC_ID).get();

  if (!balanceDoc.exists) {
    return null;
  }

  const data = balanceDoc.data() as FirestoreUserCredits;
  return toPortableCredits(data);
}

/**
 * Options for `initializeUserCredits`: the core `signupBonus` and the Firestore-only
 * `signupGrantClaim` and grant guards.
 */
export interface InitializeUserCreditsOptions
  extends CoreInitializeUserCreditsOptions,
    GrantGuardOptions {
  /**
   * The document that records a signup grant was already given, computed by the
   * app (for example from a keyed email hash). It decides the signup grant when this
   * call creates the account, and is never read for an existing account.
   */
  signupGrantClaim?: DocumentReference;
}

/**
 * Create the account if it is missing, in one transaction. An existing account is
 * returned unchanged, so a late second call cannot wipe a balance already in use.
 *
 * With `signupBonus`, `balance` and `monthlyLimit` are `initialBalance`, the tier's
 * allotment, and the gift is `bonusCredits`, which a subscription grant, the expiry cap
 * and a tier write leave alone. With `signupGrantClaim` too, the bonus is 0 when the
 * claim document exists, and a bonus above 0 writes the claim. The claim, the account
 * and its one journal line (`signupJournalInput`) are written in one transaction.
 *
 * Without `signupBonus` (deprecated for a signup gift, since the first subscription
 * replaces it): with `signupGrantClaim`, a new account starts at 0 when the claim
 * document exists. Otherwise it gets `initialBalance`, and a grant above 0 writes the
 * claim. `monthlyLimit` is `initialBalance` either way, because it describes the tier
 * and not this account's grant. A balance above 0 is journaled in the same transaction.
 *
 * The claim holds only a server timestamp. `signupGrant` on the balance document
 * records a grant given under a claim and is absent otherwise.
 */
export async function initializeUserCredits(
  db: Firestore,
  userId: string,
  tier: SubscriptionTier,
  initialBalance: number,
  options?: InitializeUserCreditsOptions,
  lotOptions?: LotLedgerOptions
): Promise<PortableUserCredits> {
  assertValidBalanceTarget(initialBalance, "initialBalance", { userId });
  const signupBonus = options?.signupBonus;
  // Refuses an off-grid or negative bonus, and a total the journal cannot record,
  // before the transaction.
  signupJournalInput(userId, tier, initialBalance, signupBonus);

  const creditsCol = getUserCreditsCollection(db, userId);
  const balanceRef = creditsCol.doc(BALANCE_DOC_ID);
  const claimRef = options?.signupGrantClaim;

  const report = new LotDriftReporter(lotOptions, userId, "initializeUserCredits");
  const created = await db.runTransaction(async (transaction) => {
    report.begin();
    const balanceDoc = await transaction.get(balanceRef);
    if (balanceDoc.exists) {
      return toPortableCredits(balanceDoc.data() as FirestoreUserCredits);
    }

    const refusal = await grantRefusal(transaction, options);
    if (refusal) throw refusal;
    const claimTaken = claimRef ? (await transaction.get(claimRef)).exists : false;
    // The grant the claim guards: the bonus when there is one, else the legacy balance.
    const balance = signupBonus === undefined && claimTaken ? 0 : initialBalance;
    const bonus = signupBonus === undefined ? 0 : claimTaken ? 0 : signupBonus;
    const granted = signupBonus === undefined ? balance : bonus;
    if (claimRef && !claimTaken && granted > 0) {
      transaction.create(claimRef, { claimedAt: FieldValue.serverTimestamp() });
    }

    // A new account's credits are free: the tier's allotment and the signup gift.
    const lots = planFirestoreLots(lotOptions, {
      raw: null,
      after: lotBucketsAfter(balance, 0, bonus),
      opRef: newLotOpRef(),
      apply: (plan) =>
        planLotGrant(
          planLotGrant(plan, {
            bucket: "balance",
            credits: balance,
            spec: { funding: "free" },
            sourceType: "signup",
          }),
          { bucket: "bonus", credits: bonus, spec: { funding: "free" }, sourceType: "signup" }
        ),
    });
    report.track(lots);

    const now = new Date();
    const initialCredits = {
      userId,
      balance,
      bonusCredits: bonus,
      reserved: 0,
      tier,
      monthlyLimit: initialBalance,
      monthlyUsed: 0,
      monthlyResetAt: getNextMonthStart(now).toISOString(),
      subscriptionExpiresAt: null,
      ...(claimRef && granted > 0 ? { signupGrant: granted } : {}),
    };
    transaction.create(balanceRef, {
      ...initialCredits,
      ...writeLotPlan(transaction, db, userId, lots),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    const signupLine = signupJournalInput(
      userId,
      tier,
      balance,
      signupBonus === undefined ? undefined : bonus
    );
    if (signupLine) createJournalEntryInTransaction(transaction, db, signupLine);

    return {
      ...initialCredits,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  });
  report.flush();
  return created;
}

/**
 * Update user credit balance with partial updates. This writes no journal line, so a
 * tier change goes through `updateUserTier`.
 *
 * Validates that the update won't result in:
 * - Negative balance
 * - Negative reserved
 * - Reserved exceeding balance
 *
 * @throws Error if validation fails
 */
export async function updateUserCredits(
  db: Firestore,
  userId: string,
  updates: CreditBalanceUpdate,
  lotOptions?: LotLedgerOptions
): Promise<void> {
  const context = { userId, operation: "updateUserCredits" };
  assertRepresentableFields(
    {
      balance: updates.balance,
      bonusCredits: updates.bonusCredits,
      reserved: updates.reserved,
      monthlyUsed: updates.monthlyUsed,
      balanceIncrement: updates.balanceIncrement,
      bonusCreditsIncrement: updates.bonusCreditsIncrement,
      reservedIncrement: updates.reservedIncrement,
      monthlyUsedIncrement: updates.monthlyUsedIncrement,
    },
    context
  );
  if (updates.monthlyLimit !== undefined) {
    assertRepresentableTierAmount(updates.monthlyLimit, "monthlyLimit", context);
  }

  const creditsCol = getUserCreditsCollection(db, userId);
  const balanceRef = creditsCol.doc(BALANCE_DOC_ID);

  // One transaction, so the validated state is the state the write lands on and
  // increments can be applied as exact cent-grid values (FieldValue.increment adds
  // in IEEE 754: 0.1 + 0.2 stores 0.30000000000000004).
  const report = new LotDriftReporter(lotOptions, userId, "updateUserCredits");
  await db.runTransaction(async (transaction) => {
    report.begin();
    const currentDoc = await transaction.get(balanceRef);
    if (!currentDoc.exists) {
      throw new Error(`User credits not found for userId: ${userId}`);
    }
    const currentData = currentDoc.data() as FirestoreUserCredits;
    const currentCredits = toPortableCredits(currentData);

    // Validate the update won't result in invalid state
    assertValidBalanceUpdate(currentCredits, updates);

    const updateData: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
    };

    // Handle absolute value updates
    if (updates.balance !== undefined) {
      updateData.balance = updates.balance;
    }
    if (updates.bonusCredits !== undefined) updateData.bonusCredits = updates.bonusCredits;
    if (updates.reserved !== undefined) updateData.reserved = updates.reserved;
    if (updates.tier !== undefined) updateData.tier = updates.tier;
    if (updates.monthlyLimit !== undefined) updateData.monthlyLimit = updates.monthlyLimit;
    if (updates.monthlyUsed !== undefined) updateData.monthlyUsed = updates.monthlyUsed;
    if (updates.monthlyResetAt !== undefined) {
      updateData.monthlyResetAt = updates.monthlyResetAt instanceof Date
        ? updates.monthlyResetAt.toISOString()
        : updates.monthlyResetAt;
    }
    if (updates.subscriptionExpiresAt !== undefined) {
      updateData.subscriptionExpiresAt = updates.subscriptionExpiresAt instanceof Date
        ? updates.subscriptionExpiresAt.toISOString()
        : updates.subscriptionExpiresAt;
    }

    // Handle increment updates
    if (updates.balanceIncrement !== undefined) {
      updateData.balance = sumAmounts(
        updates.balance ?? currentCredits.balance,
        updates.balanceIncrement
      );
    }
    if (updates.bonusCreditsIncrement !== undefined) {
      updateData.bonusCredits = sumAmounts(
        updates.bonusCredits ?? currentCredits.bonusCredits ?? 0,
        updates.bonusCreditsIncrement
      );
    }
    if (updates.reservedIncrement !== undefined) {
      updateData.reserved = sumAmounts(
        updates.reserved ?? currentCredits.reserved ?? 0,
        updates.reservedIncrement
      );
    }
    if (updates.monthlyUsedIncrement !== undefined) {
      updateData.monthlyUsed = sumAmounts(
        updates.monthlyUsed ?? currentCredits.monthlyUsed ?? 0,
        updates.monthlyUsedIncrement
      );
    }

    assertRepresentableFields(
      {
        balance: updateData.balance,
        bonusCredits: updateData.bonusCredits,
        reserved: updateData.reserved,
        monthlyUsed: updateData.monthlyUsed,
      },
      context
    );

    // An absolute balance replaces what the marked credits were part of. An increment
    // cannot reach them, because the validator refused it, but a stored value that was
    // never within the balance stops here rather than growing with a top-up.
    const nextMarked =
      updates.balance !== undefined
        ? 0
        : Math.min(
            heldExpiredBacking(currentCredits.balance, currentCredits.expiredHoldBacking),
            (updateData.balance as number | undefined) ?? currentCredits.balance
          );
    // A raw write says nothing about where credits came from or went: the ledger only
    // follows it, and reports the move as drift.
    const lots = planFirestoreLots(lotOptions, {
      raw: currentData,
      after: lotBucketsAfter(
        (updateData.balance as number | undefined) ?? currentCredits.balance,
        nextMarked,
        (updateData.bonusCredits as number | undefined) ?? currentCredits.bonusCredits ?? 0
      ),
      opRef: newLotOpRef(),
    });
    report.track(lots);
    Object.assign(
      updateData,
      await planHoldBacking(transaction, db, userId, nextMarked, currentData)
    );

    transaction.update(balanceRef, {
      ...updateData,
      ...writeLotPlan(transaction, db, userId, lots),
    });
  });
  report.flush();
}

/**
 * Update user's subscription tier and limits
 *
 * A balance change runs in a transaction from the stored document. `balanceCap`
 * cannot write back a balance a concurrent charge has spent, and neither it nor
 * `balance` cuts through the credits backing outstanding holds. A write with neither
 * still reads the document, since it leaves the marked credits within the balance like
 * every other write. A missing account fails, as it always has. A write that moves the
 * balance is journaled in the same transaction.
 */
export async function updateUserTier(
  db: Firestore,
  userId: string,
  input: TierUpdateInput,
  lotOptions?: LotLedgerOptions
): Promise<void> {
  const context = { userId, operation: "updateUserTier" };
  assertRepresentableFields({ balance: input.balance, monthlyUsed: input.monthlyUsed }, context);
  assertRepresentableTierAmount(input.monthlyLimit, "monthlyLimit", context);
  assertValidTierBalanceInput(input, context);

  const creditsCol = getUserCreditsCollection(db, userId);
  const balanceRef = creditsCol.doc(BALANCE_DOC_ID);

  const updateData: Record<string, unknown> = {
    tier: input.tier,
    monthlyLimit: input.monthlyLimit,
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (input.monthlyUsed !== undefined) updateData.monthlyUsed = input.monthlyUsed;
  if (input.subscriptionExpiresAt !== undefined) {
    updateData.subscriptionExpiresAt = input.subscriptionExpiresAt instanceof Date
      ? input.subscriptionExpiresAt.toISOString()
      : input.subscriptionExpiresAt;
  }

  const { balance, balanceCap } = input;

  const report = new LotDriftReporter(lotOptions, userId, "updateUserTier");
  await db.runTransaction(async (transaction) => {
    report.begin();
    const currentDoc = await transaction.get(balanceRef);
    if (!currentDoc.exists) {
      throw new Error(`User credits not found for userId: ${userId}`);
    }
    const raw = currentDoc.data() as FirestoreUserCredits;
    const current = readStoredCredits(raw);
    const reserved = current.reserved ?? 0;
    const bonusCredits = current.bonusCredits ?? 0;

    let planned: ReturnType<typeof planBalanceTarget> | undefined;
    if (balance !== undefined) {
      planned = planBalanceTarget(balance, reserved, bonusCredits);
    } else if (balanceCap !== undefined && !isFreeTier(current.tier)) {
      planned = planBalanceCap(
        current.balance,
        balanceCap,
        reserved,
        bonusCredits,
        current.expiredHoldBacking
      );
    }

    // A balance write replaces the balance with a free grant; a cap keeps it and expires
    // the excess.
    const marked = planned ? planned.expiredHoldBacking : (current.expiredHoldBacking ?? 0);
    const after = lotBucketsAfter(planned ? planned.balance : current.balance, marked, bonusCredits);
    const lots = planFirestoreLots(lotOptions, {
      raw,
      after,
      opRef: newLotOpRef(),
      apply: (plan) => {
        if (balance !== undefined) {
          return planLotReplace(plan, {
            spendable: after.spendable,
            backing: after.backing,
            grant: { spec: { funding: "free" }, sourceType: "admin_tier" },
            reason: "tier_balance",
            ref: input.tier,
          });
        }
        if (planned) {
          return planLotCap(plan, {
            spendable: after.spendable,
            backing: after.backing,
            reason: "tier_cap",
            ref: input.tier,
          });
        }
        return plan;
      },
    });
    report.track(lots);
    const backing = await planHoldBacking(transaction, db, userId, marked, raw);

    const journalLine = planned
      ? tierChangeJournalInput({
          userId,
          previousTier: current.tier,
          newTier: input.tier,
          previousBalance: current.balance,
          newBalance: planned.balance,
          bonusCredits,
        })
      : null;

    transaction.update(balanceRef, {
      ...updateData,
      ...(planned ? { balance: planned.balance } : {}),
      ...backing,
      ...writeLotPlan(transaction, db, userId, lots),
    });
    if (journalLine) createJournalEntryInTransaction(transaction, db, journalLine);
  });
  report.flush();
}
