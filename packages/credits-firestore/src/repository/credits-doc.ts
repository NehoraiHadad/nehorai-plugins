import {
  createUserNotFoundError,
  heldExpiredBacking,
  storedAmountCeil,
  storedAmountFloor,
} from "@nehorai/credits";
import type {
  GrantOrder,
  ExpiredBackingFrontier,
  LotLedgerState,
  PortableUserCredits,
  SubscriptionTier,
} from "@nehorai/credits";
import { createHash } from "node:crypto";
import type {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  Transaction,
  UpdateData,
} from "firebase-admin/firestore";
import { toISOString } from "./shared.js";

/**
 * The balance document as stored.
 */
export interface FirestoreUserCredits {
  lastGrantOrder?: GrantOrder;
  userId: string;
  balance: number;
  bonusCredits?: number;
  reserved: number;
  tier: SubscriptionTier;
  monthlyLimit: number;
  monthlyUsed: number;
  monthlyResetAt: unknown;
  subscriptionExpiresAt?: unknown;
  /** See `PortableUserCredits.expiredHoldBacking`. Missing on older documents. */
  expiredHoldBacking?: number;
  /** See `PortableUserCredits.expiredBackingFrontier`. Missing on older documents. */
  expiredBackingFrontier?: ExpiredBackingFrontier | null;
  /** See `PortableUserCredits.signupGrant`. Missing on older documents. */
  signupGrant?: number;
  /**
   * The open credit lots, written by a repository with `lotLedger: "on"`. Missing on an
   * account no such repository has written. Never copied into `PortableUserCredits`.
   */
  lots?: LotLedgerState;
  createdAt: unknown;
  updatedAt: unknown;
}

/**
 * The stored amounts as the ledger may act on them.
 *
 * Documents written before 3.0.0 can hold float noise from `FieldValue.increment` and
 * values off the cent grid, and a bad marked total. Nothing that reads them should mint
 * a credit or lock a hold, so what the account owns rounds down, what it owes rounds up,
 * and the marked total is held within the balance. The next write stores these values.
 * Compare with the raw document when deciding what that write has to repair.
 */
export function readStoredCredits(raw: FirestoreUserCredits): FirestoreUserCredits {
  const balance = storedAmountFloor(raw.balance);
  return {
    ...raw,
    balance,
    ...(raw.bonusCredits !== undefined ? { bonusCredits: storedAmountFloor(raw.bonusCredits) } : {}),
    reserved: storedAmountCeil(raw.reserved),
    monthlyUsed: storedAmountFloor(raw.monthlyUsed),
    ...(raw.expiredHoldBacking !== undefined
      ? { expiredHoldBacking: heldExpiredBacking(balance, storedAmountCeil(raw.expiredHoldBacking)) }
      : {}),
  };
}

/**
 * Convert the stored document to portable format
 */
export function toPortableCredits(raw: FirestoreUserCredits): PortableUserCredits {
  const data = readStoredCredits(raw);
  return {
    userId: data.userId,
    ...(data.lastGrantOrder && { lastGrantOrder: data.lastGrantOrder }),
    balance: data.balance,
    bonusCredits: data.bonusCredits ?? 0,
    reserved: data.reserved,
    tier: data.tier,
    monthlyLimit: data.monthlyLimit,
    monthlyUsed: data.monthlyUsed,
    monthlyResetAt: toISOString(data.monthlyResetAt),
    subscriptionExpiresAt: data.subscriptionExpiresAt
      ? toISOString(data.subscriptionExpiresAt)
      : null,
    ...(data.expiredHoldBacking !== undefined
      ? { expiredHoldBacking: data.expiredHoldBacking }
      : {}),
    ...(data.expiredBackingFrontier ? { expiredBackingFrontier: data.expiredBackingFrontier } : {}),
    ...(data.signupGrant !== undefined ? { signupGrant: data.signupGrant } : {}),
    createdAt: toISOString(data.createdAt),
    updatedAt: toISOString(data.updatedAt),
  };
}

/**
 * Whether a credit or a reserve may create a missing account.
 */
export interface AccountSeedOptions {
  /**
   * Default true. False makes these paths throw `USER_NOT_FOUND` for a missing
   * account and write nothing, so only `initializeUserCredits` creates accounts.
   */
  seedMissingAccounts?: boolean;
}

/** Call inside the transaction, before any write, when the account is missing. */
export function assertMayCreateAccount(userId: string, options?: AccountSeedOptions): void {
  if (options?.seedMissingAccounts === false) throw createUserNotFoundError(userId);
}

/**
 * A caller's document updated in the same transaction as a credit, and only when
 * that credit applies. A missing document fails the transaction, so no credit lands
 * for an order that is not there.
 */
export interface CallerDocUpdate {
  ref: DocumentReference;
  data: UpdateData<DocumentData>;
}

export function applyCallerDocUpdate(transaction: Transaction, update?: CallerDocUpdate): void {
  if (update) transaction.update(update.ref, update.data);
}

/**
 * Conditions checked inside the grant transaction, after replay detection.
 */
export interface GrantGuardOptions {
  /**
   * Refuse the grant while this document exists, for example a record that the account's
   * deletion has begun. It is read in the grant's own transaction, so a document created
   * concurrently either commits after the grant or makes it throw `GrantBlockedError`
   * with nothing written. A repeat of a grant that already landed does not read it.
   */
  unlessExists?: DocumentReference;
  /**
   * Require exactly true, including when the document is missing. Firestore may
   * retry the transaction, so allow must be pure. A thrown error aborts the grant.
   */
  onlyIf?: { ref: DocumentReference; allow: (snap: DocumentSnapshot) => boolean };
}

/** The guards of a grant that applies once per key, with the caller's own check. */
export interface CheckedGrantOptions extends GrantGuardOptions {
  /**
   * Read additional grant conditions in this transaction. Runs on each new grant
   * attempt after unlessExists and onlyIf, never on replay or conflict. Use only
   * transaction reads, since Firestore can retry. Throw to abort without writing.
   */
  checkGrant?: (tx: Transaction) => Promise<void>;
}

/** A guard refused the grant before any write. */
export class GrantBlockedError extends Error {
  constructor(
    readonly guardPath: string,
    readonly guard: "unlessExists" | "onlyIf" = "unlessExists"
  ) {
    super(
      guard === "unlessExists"
        ? "Grant refused: its unlessExists document exists. Nothing was written."
        : "Grant refused: onlyIf did not return true. Nothing was written."
    );
    this.name = "GrantBlockedError";
  }
}

/** Return a refusal separately from errors thrown by the caller's predicate. */
export async function grantRefusal(
  transaction: Transaction,
  guard?: GrantGuardOptions
): Promise<GrantBlockedError | null> {
  const ref = guard?.unlessExists;
  if (ref && (await transaction.get(ref)).exists) return new GrantBlockedError(ref.path);
  const condition = guard?.onlyIf;
  if (condition && condition.allow(await transaction.get(condition.ref)) !== true) {
    return new GrantBlockedError(condition.ref.path, "onlyIf");
  }
  return null;
}

/** A document id for a caller key, which may contain `/`. */
export function deterministicDocId(prefix: string, key: string): string {
  return `${prefix}-${createHash("sha256").update(key).digest("hex")}`;
}
