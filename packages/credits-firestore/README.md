# @nehorai/credits-firestore

Firestore implementation of the [`@nehorai/credits`](https://www.npmjs.com/package/@nehorai/credits) repository interface. Provides atomic credit operations using Firestore transactions.

## Features

- **Atomic operations** -- All credit mutations use Firestore transactions to prevent race conditions
- **Two-phase commit** -- Reserve, commit, and release credits atomically
- **Monthly reset** -- Optimistic-locking-based monthly credit reset
- **Subscription management** -- Tier upgrades/downgrades with grace periods
- **Reservation cleanup** -- Batch expiration of stale reservations
- **Journal and audit trail** -- Full audit log of every credit change
- **Re-exports `@nehorai/credits`** -- All core types and utilities available from this package

## Installation

```bash
pnpm add @nehorai/credits-firestore firebase-admin
```

`firebase-admin` >= 12.0.0 is a peer dependency.

## Quick Start

```typescript
import {
  createFirestoreCreditRepository,
  CreditsService,
} from "@nehorai/credits-firestore";
import { getFirestore } from "firebase-admin/firestore";

// Create the repository with your Firestore instance
const db = getFirestore();
const repository = createFirestoreCreditRepository(db);

// Use with CreditsService from @nehorai/credits
const service = new CreditsService(repository);

// All operations are now backed by Firestore
const credits = await service.getOrCreateUserCredits("user-123");
const reservation = await service.reserveCredits("user-123", 10, "story_generation");
```

## Firestore Collections

The repository uses subcollections under each user document:

| Path | Description |
|------|-------------|
| `users/{userId}/credits/balance` | User's credit balance document |
| `users/{userId}/transactions` | Credit transaction history |
| `users/{userId}/reservations` | In-flight credit reservations |
| `users/{userId}/credits/data/journal` | Audit trail journal entries |
| `users/{userId}/credits/data/lots/{lotId}` | Lot headers (with `lotLedger: "on"`), with `userId` for collection-group queries |
| `users/{userId}/credits/data/lot_events/{id}` | Lot events: expiry, adjustment, refund, chargeback, reconcile. Created once per key, with `userId` |
| `usage_logs` | Global usage log collection |

## API Reference

### `FirestoreCreditRepository`

Implements `ICreditRepository` from `@nehorai/credits`. All methods use Firestore transactions for atomicity.

```typescript
import { FirestoreCreditRepository } from "@nehorai/credits-firestore";

const repository = new FirestoreCreditRepository(db, {
  getMonthlyLimit: (tier) => tierLimits[tier], // Optional custom tier limits
});
```

### `createFirestoreCreditRepository(db, options?)`

Factory function that returns an `ICreditRepository` instance:

```typescript
import { createFirestoreCreditRepository } from "@nehorai/credits-firestore";

const repository = createFirestoreCreditRepository(db);
```

#### Options

| Option | Type | Description |
|--------|------|-------------|
| `getMonthlyLimit` | `(tier: SubscriptionTier) => number` | Custom monthly limit resolver for tier-based resets |
| `resolveMonthlyReset` | `(credits: { tier: SubscriptionTier; balance: number }) => { balance: number; monthlyLimit?: number } \| null` | Decides a due reset inside the transaction, from the current tier and balance. `null`: no reset and no write. Takes precedence over `getMonthlyLimit`. `monthlyLimit` is written only when returned, and a throw aborts. Must be synchronous and free of side effects, because a contended transaction runs it again. The balance is floored at the credits backing outstanding holds. |
| `getDowngradeBalanceCap` | `() => number` | Balance cap and `monthlyLimit` on a subscription-expiry downgrade. Default: `DEFAULT_FREE_CREDITS`. |
| `lotLedger` | `"off" \| "on"` | Default `"off"`. `"on"` records credit lots: the open lots inline on the balance document (`lots`), headers and events in the subcollections above, and `lotDraws` / `lotTotals` on committed reservations. Enables `getLotLedger`, `getLotHeader` and `reverseLot`. |
| `onLotDrift` | `(report: LotDriftReport) => void` | Called after a committed write that repaired a gap another writer left, or recorded an anomaly such as `paid_tier_reset`. A throw is ignored. |
| `seedMissingAccounts` | `boolean` | Default `true`: `addCreditsAtomic`, `reserveCreditsAtomic` and `reserveCreditsV2` create a missing account with `DEFAULT_FREE_CREDITS`, and `addCreditsIdempotent` creates one at 0. `false`: all four throw `USER_NOT_FOUND` and write nothing, so call `initializeUserCredits` first. |

### Credit lots

With `lotLedger: "on"` every writer keeps the inline lots equal to the balance in the same
transaction. Pass what credits were paid as a `LotSpec`: `options.lot` on
`addCreditsAtomic` and `addCreditsIdempotent`, and `lot` on `grantSubscriptionCycle`. A
subscription grant keeps only the new plan's credits; the old allotment expires, except
what backs open holds. `reverseLot` refunds or charges back one lot, keyed by
`reversalKey`. See the `@nehorai/credits` README for the model.

### Once-only credits and the signup claim

These are Firestore-specific, on `FirestoreCreditRepository`. Each runs in one
transaction, and `alsoUpdate` (`{ ref: DocumentReference, data }`) updates a document
of yours in it, only when the credit applies. A missing document fails the transaction.

```typescript
const repo = createFirestoreCreditRepository(db);

// Creates only if missing. `balance` and `monthlyLimit` are the tier allotment (0 here);
// the gift is `bonusCredits`, which grants, caps and tier writes keep. A taken claim
// gives a bonus of 0.
await repo.initializeUserCredits(userId, "free", 0, {
  signupBonus: 65,
  signupGrantClaim: claimRef,
});

// `created`, `replayed` or `conflict`. The guard is per user.
await repo.addCreditsIdempotent({
  userId,
  amount,
  description,
  paymentRef,
  alsoUpdate: { ref: orderRef, data: { creditsGranted: true } },
});

// `granted`, `replayed` or `conflict`. Sets the balance; bonus and holds are untouched.
await repo.grantSubscriptionCycle({
  userId,
  grantKey: chargeId,
  tier,
  credits,
  subscriptionExpiresAt: periodEnd,
  monthlyResetAt,
  description,
});
```

For a paid period, add `order: { sequence, period }` to the cycle input.
This overload returns `"granted"` for a new grant or a replay, `"blocked"`
when the `unlessExists` document exists, and `"superseded"` for an equal or
older order under a different key. Only a new grant writes the balance,
journal, lots or `alsoUpdate`. Calls without an order retain the outcomes above.

#### Refusing a grant: `unlessExists`

Pass `unlessExists: DocumentReference` to refuse a grant while a document of yours exists,
for example a record that the account's deletion has begun. The grant's transaction reads
it before it writes, so a document created at the same moment either commits after the
grant or refuses it. Except for ordered cycles, a refusal throws `GrantBlockedError` (`guardPath` is the document's
path) and writes nothing.

```typescript
try {
  await repo.addCreditsIdempotent({ userId, amount, description, paymentRef, unlessExists: erasedRef });
} catch (error) {
  if (!(error instanceof GrantBlockedError)) throw error;
  // Final while the document exists: refund the payment, do not retry.
}
```

#### Refusing a grant: `onlyIf`

Use `onlyIf` when a document always exists and its contents decide whether
delivery is safe. An earlier check in the app can go stale before the grant.
Read the reversal state and mark delivery in the same transaction:

```typescript
await repo.addCreditsIdempotent({
  userId, amount, description, paymentRef,
  options: { lot: { funding: "paid", valueMicros } },
  unlessExists: erasedRef,
  onlyIf: {
    ref: paymentRefDoc,
    allow: snap => snap.exists && snap.get("refunded") === false,
  },
  alsoUpdate: { ref: paymentRefDoc, data: { delivered: true } },
});
```

Firestore can retry the transaction. Keep `allow` pure, synchronous and free of
side effects. It receives the document snapshot even if the document is missing.
Only the boolean `true` permits the write. A refusal throws `GrantBlockedError`
with `guard === "onlyIf"` and `guardPath`, including on ordered cycles. An error
thrown by the predicate propagates unchanged. Neither case writes anything.

With both guards, `unlessExists` runs first. Its refusal has
`guard === "unlessExists"` or returns `"blocked"` for ordered cycles as before.
A landed grant replays before either guard. If the grant wins the race, the
refund transaction must read the delivery marker and handle the credits.

The paths that pay out credits or can create the account take both guards: `addCreditsIdempotent`
and `grantSubscriptionCycle` (on the input), `addCreditsAtomic` and `initializeUserCredits`
(on the options). A repeat of a grant that already landed, and `initializeUserCredits` on
an existing account, return as before without reading the document. A missing account
is checked after the guards.

`updateUserTier`, `updateUserCredits` and the monthly reset do not take guards: they only
change an existing account. The reserve calls do not either, so set
`seedMissingAccounts: false` if a reserve must not recreate an account.
`@nehorai/credits-drizzle` has no equivalent: PostgreSQL does not lock a row that is
missing, so it would need a lock shared with whoever writes the guard row.

#### Checking multiple documents with `checkGrant`

`addCreditsIdempotent` and `grantSubscriptionCycle` accept an async `checkGrant`. Each transaction attempt
checks for replay or conflict first, then runs `unlessExists`, `onlyIf` and
`checkGrant` in order before writing. A thrown error propagates unchanged and
aborts the grant, including `alsoUpdate`. Use the supplied transaction for every
read. Keep the callback free of writes, provider calls and other side effects
because Firestore can run it again.

```ts
await repo.addCreditsIdempotent({
  userId, amount, description, paymentRef,
  async checkGrant(tx) {
    const answer = await tx.get(attemptRef);
    if (answer.get("refused") === true) throw new Error("Attempt refused");
    if (!(await runtime.canGrant(paymentKey, storage.grantReader(tx)))) {
      throw new Error("Payment is ineligible");
    }
  },
});
```

**Pass a signup gift as `signupBonus`, not as `initialBalance`.** Passing it as
`initialBalance` (the 3.1.0 call, still supported and unchanged) puts the gift in
`balance`, and `grantSubscriptionCycle`, the expiry cap and a paid `updateUserTier` all
replace or cap `balance`, so the first subscription loses whatever was unspent. That
usage is deprecated for a gift. Without `signupBonus` the claim guards `initialBalance`
as before.

`signupGrant` on the account is the amount granted (the bonus, or the legacy balance),
and is absent when no grant was given: a taken claim, a zero grant, or an account
created without a claim. The claim, the account and its journal lines commit in one
transaction. Whichever call creates an account, a starting balance above 0 is journaled
in that transaction with `source: "bonus"`, in one line. With `signupBonus`, that line's
`amount` and `balanceAfter` are the allotment plus the bonus, and `metadata.buckets` is
`{ balance, bonus }`. `updateUserTier` journals in its transaction when it
moves the balance: `subscription_upgrade` for a raise, `subscription_downgrade` for a cut.
`expiredHoldBacking` is the part of `balance` kept only to back holds. A hold from 2.2.0
keeps the share stored on its document, as `expiredBacking`. Other shares are allocated
oldest hold first, so `expiredBackingFrontier` on the balance document describes them
all: an older hold carries its full amount, the frontier hold its `share`, and a newer
one none, including a hold placed after the expiry. Closing a hold
settles its own share only: a commit consumes it, and a release or expiry removes it
from the balance. So final balances do not depend on the order holds close in, and a
deduct never lands on these credits. A write that changes the total reads the open holds
in its transaction, only when such credits exist, and writes a hold only to change a
stored 2.2.0 share. If that read cannot finish within Firestore's transaction limits (270
seconds, 60 idle), the operation fails and nothing is written.

### Module Functions

For advanced use cases, individual operation modules are exported:

```typescript
import {
  BalanceOps,
  TransactionOps,
  ReservationAtomicOps,
  ReservationCrudOps,
  UsageLogOps,
  CleanupOps,
  SubscriptionOps,
  JournalOps,
} from "@nehorai/credits-firestore";

// Use module functions directly with a Firestore instance
const credits = await BalanceOps.getUserCredits(db, userId);
```

### Utility Exports

```typescript
import {
  // Collection helpers
  COLLECTIONS,
  BALANCE_DOC_ID,
  getUserCreditsCollection,
  getUserTransactionsCollection,
  getUserReservationsCollection,
  getUsageLogsCollection,
  // Conversion utilities
  toISOString,
  toDate,
  timestampToISO,
  timestampToDate,
  calculateCreditDeduction,
  // State machine
  isValidTransition,
  validateTransition,
  getValidNextStates,
  isTerminalState,
  // Validation
  validateBalanceUpdate,
  assertValidBalanceUpdate,
  // Path helpers
  getUserCreditsPath,
  getUserTransactionsPath,
  getUserReservationsPath,
  getUserJournalPath,
} from "@nehorai/credits-firestore";
```

## Related Packages

| Package | Description |
|---------|-------------|
| [`@nehorai/credits`](https://www.npmjs.com/package/@nehorai/credits) | Core credit system (types, service, in-memory repository) |
| [`@nehorai/credits-nextjs`](https://www.npmjs.com/package/@nehorai/credits-nextjs) | Next.js adapter with NextAuth integration |

## Repository

[https://github.com/NehoraiHadad/nehorai-plugins](https://github.com/NehoraiHadad/nehorai-plugins)

## License

MIT
