import { sumAmounts } from "./amount.js";
import type { GrantOrder } from "./subscription-grant.js";
import type { LotDraw, LotTotals } from "./lots.js";
/**
 * Portable credits types - framework and database agnostic
 *
 * These types use standard JavaScript types (string, Date) instead of
 * Firebase-specific types (Timestamp). This makes the credits system
 * portable to other environments without Firebase dependencies.
 *
 * Note: Firestore Timestamp is handled by the credits-firestore adapter.
 */

// ==================== Utility Functions ====================

/**
 * Calculate available credits from balance, bonus, and reserved amounts.
 *
 * Available = balance + bonusCredits - reserved
 *
 * @param balance - Regular monthly credits
 * @param bonusCredits - Purchased/admin credits
 * @param reserved - Credits locked for in-flight operations
 * @returns Available credits for new operations
 */
export function calculateAvailableCredits(
  balance: number,
  bonusCredits: number,
  reserved: number
): number {
  return sumAmounts(balance, bonusCredits, -reserved);
}

/**
 * Convert various timestamp formats to ISO string.
 *
 * Handles:
 * - Date objects
 * - ISO string (returned as-is)
 * - Timestamp-like objects with toDate() method (Firebase)
 * - undefined/null (returns current time)
 *
 * @param value - Value to convert
 * @returns ISO 8601 string
 */
export function toPortableTimestamp(value: unknown): string {
  if (!value) {
    return new Date().toISOString();
  }

  if (typeof value === "string") {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (
    typeof value === "object" &&
    value !== null &&
    "toDate" in value &&
    typeof (value as { toDate: () => Date }).toDate === "function"
  ) {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }

  return new Date().toISOString();
}

/**
 * Convert various timestamp formats to Date object.
 *
 * Handles:
 * - Date objects (returned as-is)
 * - ISO string
 * - Timestamp-like objects with toDate() method (Firebase)
 * - Invalid values (returns current date)
 *
 * @param value - Value to convert
 * @returns Date object
 */
export function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }

  if (typeof value === "string") {
    return new Date(value);
  }

  if (
    typeof value === "object" &&
    value !== null &&
    "toDate" in value &&
    typeof (value as { toDate: () => Date }).toDate === "function"
  ) {
    return (value as { toDate: () => Date }).toDate();
  }

  return new Date();
}

// ==================== Subscription Types ====================

/**
 * Built-in tier ids (autocomplete) — apps may add more via config.
 */
export type BuiltinTier = "free" | "basic" | "premium" | "unlimited";

/**
 * Subscription tiers for the credits system.
 *
 * Any built-in OR any config-defined tier id. The `(string & {})` keeps builtin
 * autocomplete while accepting arbitrary configured tiers.
 */
export type SubscriptionTier = BuiltinTier | (string & {});

// ==================== Operation Types ====================

/**
 * Operation types for cost tracking (provider-agnostic)
 *
 * Dynamic string type - any operation configured in the system is valid.
 */
export type CreditOperationType = string;

/**
 * AI providers
 */
export type AIProviderType = "gemini";

/**
 * Resource type for usage logging
 */
export type ResourceType = string;

// ==================== User Credits ====================

/**
 * Portable user credits balance
 *
 * Uses ISO string timestamps instead of Firebase Timestamp.
 * This type is safe for JSON serialization and works across frameworks.
 */
export interface PortableUserCredits {
  userId: string;
  /** Latest paid cycle applied to this account. Absent until the first ordered grant. */
  lastGrantOrder?: GrantOrder;
  /** Current available balance (monthly credits, reset each month) */
  balance: number;
  /** Bonus credits from purchases/admin (never reset, persist until used) */
  bonusCredits: number;
  /** Credits currently reserved for in-flight operations */
  reserved: number;
  /** User's subscription tier */
  tier: SubscriptionTier;
  /** Monthly credit limit based on tier (0 = unlimited) */
  monthlyLimit: number;
  /** Credits used this month (resets monthly) */
  monthlyUsed: number;
  /** When monthly credits reset (start of next month) - ISO 8601 */
  monthlyResetAt: string;
  /** Subscription expiry (null/undefined for free tier) - ISO 8601 or null */
  subscriptionExpiresAt?: string | null;
  /**
   * The part of `balance` a balance-lowering write kept only to back outstanding
   * holds. A commit consumes it; a release or expiry removes it from `balance`.
   * Absent means 0. See `planBalanceCap`.
   */
  expiredHoldBacking?: number;
  /**
   * Where those credits end among the open holds, so a hold's share needs no write
   * to the hold. Internal to the repositories: `toClientUserCredits` drops it.
   */
  expiredBackingFrontier?: ExpiredBackingFrontier | null;
  /**
   * Set when the account was created with a signup-grant claim and given a grant:
   * the amount granted (the `signupBonus`, or the legacy `initialBalance`). Absent
   * when the claim was already taken, the grant was 0, or there was no claim.
   */
  signupGrant?: number;
  /** Creation timestamp - ISO 8601 */
  createdAt: string;
  /** Last update timestamp - ISO 8601 */
  updatedAt: string;
}

// ==================== Reservation Types ====================

/**
 * The newest open hold carrying marked credits (`expiredHoldBacking`).
 *
 * Credits are marked oldest hold first, so a single point describes every share:
 * a hold older than this carries its full amount, this hold carries `share`, and a
 * newer one carries nothing. A marked credit leaves the balance when its hold closes,
 * however it closes. See `allocateExpiredBacking` and `holdExpiredBacking`.
 */
export interface ExpiredBackingFrontier {
  /** The hold's `holdPlacedAt`. */
  holdPlacedAt: string;
  /** The hold's id, which orders holds placed in the same millisecond. */
  id: string;
  share: number;
}

/**
 * Credit reservation status for two-phase commit
 */
export type ReservationStatus = "reserved" | "committed" | "released" | "expired";

/**
 * Portable credit reservation
 *
 * Used for two-phase commit to prevent double-spending.
 */
export interface PortableReservation {
  id: string;
  userId: string;
  /** Amount of credits reserved */
  amount: number;
  /** Operation type for tracking */
  operationType: CreditOperationType;
  /** Current status of reservation */
  status: ReservationStatus;
  /** When reservation was created - ISO 8601 */
  createdAt: string;
  /** When reservation expires (for cleanup) - ISO 8601 */
  expiresAt: string;
  /** When reservation was committed/released - ISO 8601 or undefined */
  completedAt?: string;
  /**
   * Caller-supplied idempotency key (V2). Absent on legacy reservations.
   * Unique per user; a replay with the same key returns this same reservation.
   */
  idempotencyKey?: string;
  /**
   * When the atomic reserve placed this hold - ISO 8601, or absent.
   *
   * Written by `reserveCreditsV2` inside the same transaction that increases
   * `reserved`, so its presence is proof that the hold exists. `createReservation`
   * never sets it, and the V2 transitions refuse to move a row without it.
   * See `assertHoldPlaced` in `core/reservation-integrity.ts`.
   */
  holdPlacedAt?: string;
  /**
   * This hold's share of the marked credits, stored by 2.2.0. A hold placed since carries
   * none and takes its share from the account's frontier. See `holdExpiredBacking`.
   */
  expiredBacking?: number;
  /**
   * The lots that paid for a committed hold, in draw order. Written by the commit when
   * the repository records lots (`lotLedger: "on"`), absent otherwise.
   */
  lotDraws?: LotDraw[];
  /** The sums of `lotDraws`: revenue, fee and credits by funding. Absent with them. */
  lotTotals?: LotTotals;
}

// ==================== Result Types ====================

/**
 * Result of a credit check operation
 */
export interface CreditCheckResult {
  /** Whether user has sufficient credits */
  hasCredits: boolean;
  /** Current balance (balance + bonusCredits) */
  balance: number;
  /** Required credits for operation */
  required: number;
  /** Shortfall if insufficient */
  shortfall: number;
}

/**
 * Result of a one-shot atomic credit deduction (see `CreditsService.deductCredits`).
 *
 * Discriminated on `success` so callers get exhaustive narrowing:
 * - `success: true`  -> `newBalance` is populated, `available`/`shortfall` are not present.
 * - `success: false` -> `available`/`shortfall` describe the shortfall, no mutation occurred.
 */
export type DeductCreditsResult =
  | {
      success: true;
      /** Combined balance (balance + bonusCredits) after the deduction */
      newBalance: number;
    }
  | {
      success: false;
      reason: "insufficient";
      /** Combined balance (balance + bonusCredits - reserved) available before the attempt */
      available: number;
      /** Credits that were requested */
      required: number;
      /** How many more credits would have been needed */
      shortfall: number;
    };

/**
 * Result of monthly reset operation
 */
export interface MonthlyResetResult {
  /** Whether the reset was performed */
  wasReset: boolean;
  /** The user credits after the operation */
  credits: PortableUserCredits;
  /**
   * `true` when the repository wrote the reset's journal entry inside the same
   * atomic step as the balance write. The service then skips its own journal
   * call — a separate call sits outside the reset's atomicity, and if it fails
   * after the CAS was consumed, the line is lost for good (no retry ever sees
   * the reset again). Absent/`false` means the repository did not journal and
   * the service falls back to the legacy non-atomic write.
   */
  journaled?: boolean;
}

/**
 * Result of subscription expiry check
 */
export interface SubscriptionExpiryResult {
  /** Whether the subscription was downgraded */
  wasDowngraded: boolean;
  /** Whether user is in grace period */
  inGracePeriod: boolean;
  /** Days remaining in grace period (0 if not in grace) */
  graceDaysRemaining: number;
  /** The user credits after the operation */
  credits: PortableUserCredits;
  /**
   * `true` when the repository wrote the downgrade's journal entry inside the
   * same atomic step as the tier write. The service then skips its own journal
   * call — a separate call sits outside the downgrade's atomicity, and if it
   * fails after the tier write committed, the account is downgraded with no
   * audit line and no retry ever fires (the row is no longer eligible).
   * Absent/`false` means the repository did not journal and the service falls
   * back to the legacy non-atomic write.
   */
  journaled?: boolean;
}

// ==================== Transaction Types ====================

/**
 * Credit transaction type
 */
export type TransactionType = "purchase" | "subscription" | "bonus" | "refund" | "adjustment";

/**
 * Portable credit transaction
 */
export interface PortableTransaction {
  id: string;
  userId: string;
  type: TransactionType;
  /** Amount of credits (positive for additions, negative for deductions) */
  amount: number;
  description: string;
  /** Reference to payment provider */
  paymentRef?: string;
  previousBalance: number;
  newBalance: number;
  createdAt: string;
}

// ==================== Journal Types ====================

/**
 * Source of a credit journal entry
 */
export type CreditSource =
  | "operation_commit"
  | "operation_release"
  | "purchase"
  | "subscription_grant"
  | "subscription_upgrade"
  | "subscription_downgrade"
  | "monthly_reset"
  | "bonus"
  | "refund"
  | "admin_adjustment"
  | "expiry"
  | "reservation_expired";

/**
 * Type of reference for a journal entry
 */
export type JournalReferenceType =
  | "reservation"
  | "transaction"
  | "adjustment"
  | "reset"
  | "subscription";

/**
 * Portable credit journal entry for audit trail
 */
export interface PortableJournalEntry {
  id: string;
  userId: string;
  /** Type of entry - debit decreases balance, credit increases balance */
  entryType: "debit" | "credit";
  /** Amount of credits involved */
  amount: number;
  /** `balance + bonusCredits` after this entry */
  balanceAfter: number;
  /**
   * `balance + bonusCredits` before this entry, read in the same atomic step.
   * Absent on entries written before 3.0.0.
   */
  balanceBefore?: number;
  /** Source of the credit change */
  source: CreditSource;
  /** Reference ID (e.g., reservationId, transactionId) */
  referenceId: string;
  /** Type of reference */
  referenceType: JournalReferenceType;
  /** Human-readable description */
  description: string;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  /**
   * Deterministic key that makes this entry unique per user (V2). Absent on
   * legacy entries; present entries cannot be written twice.
   */
  idempotencyKey?: string;
  /** When this entry was created - ISO 8601 */
  createdAt: string;
}

// ==================== Usage Types ====================

/**
 * Portable usage log entry
 */
export interface PortableUsageLog {
  id: string;
  userId: string;
  operationType: CreditOperationType;
  provider: AIProviderType;
  creditsUsed: number;
  success: boolean;
  errorMessage?: string;
  resourceId?: string;
  resourceType?: ResourceType;
  requestId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

/**
 * User-friendly usage history entry
 */
export interface UsageHistoryEntry {
  id: string;
  /** Type of entry for display */
  type: "usage" | "purchase" | "bonus" | "reset" | "refund" | "adjustment";
  /** Positive = earned, Negative = spent */
  creditsChange: number;
  /** Balance after this entry */
  balanceAfter: number;
  /** Human-readable description */
  description: string;
  /** When this occurred - ISO 8601 */
  createdAt: string;
}

/**
 * Paginated usage history response
 */
export interface UsageHistoryResponse {
  entries: UsageHistoryEntry[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
}

// ==================== Tier Configuration ====================

/**
 * Tier configuration for credit limits and pricing
 */
export interface TierConfig {
  tier: SubscriptionTier;
  monthlyCredits: number;
  priceUsd: number;
  features: string[];
  /** Free/default tier marker — no subscription expiry, balance untouched on tier change. Defaults to priceUsd === 0. */
  isFree?: boolean;
  /** Unlimited tier marker. Defaults to monthlyCredits === 0. */
  unlimited?: boolean;
  /** Tier assigned to brand-new users. Defaults to the tier flagged isFree. */
  isDefault?: boolean;
}

// ==================== Options Types ====================

/**
 * Options for withCredits HOF
 */
export interface WithCreditsOptions {
  /** Operation type for cost lookup */
  operationType: CreditOperationType;
  /** AI provider (defaults to "gemini") */
  provider?: AIProviderType;
  /**
   * Custom cost override (use with caution). Must be a movable amount: only a
   * cost of 0 in `operationCosts` makes an operation free, so a computed
   * override that lands on 0 is refused rather than run for nothing.
   */
  customCost?: number;
  /** Resource ID for usage logging */
  resourceId?: string;
  /** Resource type for usage logging */
  resourceType?: ResourceType;
}

// ==================== Constants ====================
