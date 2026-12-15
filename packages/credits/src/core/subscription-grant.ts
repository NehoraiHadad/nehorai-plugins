import {
  assertRepresentableFields,
  assertValidBalanceTarget,
  planBalanceTarget,
  sumAmounts,
} from "./amount.js";
import { isValidIdempotencyKey } from "./idempotency.js";
import { CreditError, CreditErrorCode } from "./errors.js";
import type { SubscriptionTier } from "./types.js";

export interface GrantOrder {
  sequence: number;
  period: number;
}

export type GrantResult = "granted" | "blocked" | "superseded";

export interface SubscriptionCycleInput {
  userId: string;
  /** Stable per user across deliveries of this cycle. */
  grantKey: string;
  tier: SubscriptionTier;
  /** Replaces the spendable balance. */
  credits: number;
  /** Defaults to credits. */
  monthlyLimit?: number;
  subscriptionExpiresAt: Date | string;
  monthlyResetAt: Date | string;
  description: string;
  metadata?: Record<string, unknown>;
}

export interface OrderedSubscriptionGrant<Guard> extends SubscriptionCycleInput {
  order: GrantOrder;
  unlessExists?: Guard;
}

/** Under the account lock, replay the key first, then check erasure, then order. */
export interface SubscriptionGrantRepository<Guard> {
  grantSubscriptionCycle(input: OrderedSubscriptionGrant<Guard>): Promise<GrantResult>;
}

export function subscriptionGrantKey(key: string): string {
  if (!isValidIdempotencyKey(key)) {
    throw new CreditError("A subscription grant needs a key", CreditErrorCode.INVALID_IDEMPOTENCY_KEY);
  }
  return `subscription-grant:${key}`;
}

function assertOrder(order: GrantOrder): void {
  if (
    !Number.isSafeInteger(order?.sequence) ||
    !Number.isSafeInteger(order?.period) ||
    order.sequence < 0 ||
    order.period < 0
  ) {
    throw new RangeError("Grant sequence and period must be non-negative safe integers");
  }
}

/** Copy only the pair, even when the caller passed a whole payment task as its order. */
export function nextGrantOrder(order: GrantOrder, last?: GrantOrder): GrantOrder | null {
  assertOrder(order);
  const { sequence, period } = order;
  if (last !== undefined) {
    assertOrder(last);
    if (last.sequence > sequence || (last.sequence === sequence && last.period >= period)) {
      return null;
    }
  }
  return { sequence, period };
}

export function planSubscriptionGrant(input: SubscriptionCycleInput, reserved: number, bonus: number) {
  const { userId, grantKey, tier, credits, description, monthlyLimit = credits } = input;
  const context = { userId, grantKey, operation: "grantSubscriptionCycle" };
  assertValidBalanceTarget(credits, "credits", context);
  assertValidBalanceTarget(monthlyLimit, "monthlyLimit", context);
  const planned = planBalanceTarget(credits, reserved, bonus);
  const balanceAfter = sumAmounts(planned.balance, bonus);
  assertRepresentableFields({ balance: planned.balance, balanceAfter }, context);
  return {
    ...planned,
    monthlyLimit,
    journal: {
      userId,
      entryType: "credit" as const,
      amount: credits,
      balanceAfter,
      source: "subscription_grant" as const,
      referenceId: grantKey,
      referenceType: "subscription" as const,
      description,
      metadata: { ...input.metadata, tier },
    },
  };
}
