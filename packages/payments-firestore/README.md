# @nehorai/payments-firestore

Cloud Firestore implementation of `SubscriptionStorage` (and `PaymentsStorage`) from [`@nehorai/payments/core`](https://www.npmjs.com/package/@nehorai/payments).

## Installation

```bash
pnpm add @nehorai/payments-firestore @nehorai/payments firebase-admin
```

`@nehorai/payments` and `firebase-admin` (`>=12.0.0`) are peer dependencies.

## Usage

```typescript
import { getFirestore } from 'firebase-admin/firestore';
import { createFirestorePaymentsStorage } from '@nehorai/payments-firestore';

const db = getFirestore();
const storage = createFirestorePaymentsStorage(db);

// Optional collection prefix (default: "payments_core")
const prefixed = createFirestorePaymentsStorage(db, { collection: 'myapp_payments' });
```

## Collections and Document Layout

One top-level collection per record type under `<collection>` (default `payments_core`):

| Record type | Collection | Indexed query fields |
|-------------|------------|----------------------|
| `checkout` | `<prefix>_checkouts` | `orderId`, `sequence`, `nextCheckAtMs` (omitted when `null`) |
| `providerActivity` | `<prefix>_provider_activity` | none (point reads by provider and merchant account) |
| `attempt` | `<prefix>_attempts` | _(none — point lookups only)_ |
| `payment` | `<prefix>_payments` | `openHoldAtMs` (set only for unresolved holds; omitted otherwise) |
| `effect` | `<prefix>_effects` | `dueAtMs` (omitted when `null`) |
| `subscriber` | `<prefix>_subscribers` | `provider`, `merchantAccount`, `openOwedAtMs` (oldest unresolved entry, omitted when empty), `customerIds` (derived from `subscriptions`, omitted when empty), `nextCheckAtMs` (omitted when `null`) |
| `scan` | `<prefix>_scans` | _(none — point lookups only)_ |
| `reversal` | `<prefix>_reversals` | `paymentKey`, `nextCheckAtMs` (omitted when `null`) |
| `reversalClaim` | `<prefix>_reversal_claims` | none |
| `pending` | `<prefix>_pending` | `nextCheckAtMs` (omitted when `null`) |

For payments 0.9 allow server access to the new provider activity collection.
It stores one versioned clock and retry time per account with key maintenance
enabled. No backfill or additional composite index is needed.

Existing subscriber documents need a rewrite through the adapter to index any open owed entries from earlier versions.

Every document stores the full record as a JSON string in the `record` field (the sole source of truth, so nested arrays inside `order.details` round-trip intact) alongside only the top-level fields needed for queries.

Document IDs are encoded to satisfy every Firestore constraint (`/`, `.`, `..`, `__.*__`, empty strings, and the 1,500-byte limit): normal IDs are stored as `r:<percent-escaped id>` (readable in the console), and IDs that would exceed 1,500 UTF-8 bytes are stored as `h:<sha256>`.

`commit` runs in a single Firestore transaction, checks every record's version before writing, and rejects batches larger than Firestore's 500-write transaction limit.

## Firestore Indexes

### Composite indexes (must be deployed)

`latestCheckout` and `subscribersByCustomer` require composite indexes. Add these to your app's `firestore.indexes.json` (replacing `payments_core_` if you set a custom `collection` prefix):

```json
{
  "indexes": [
    {
      "collectionGroup": "payments_core_checkouts",
      "queryScope": "COLLECTION",
      "fields": [
        { "fieldPath": "orderId", "order": "ASCENDING" },
        { "fieldPath": "sequence", "order": "DESCENDING" }
      ]
    },
    {
      "collectionGroup": "payments_core_subscribers",
      "queryScope": "COLLECTION",
      "fields": [
        { "fieldPath": "provider", "order": "ASCENDING" },
        { "fieldPath": "merchantAccount", "order": "ASCENDING" },
        { "fieldPath": "customerIds", "arrayConfig": "CONTAINS" }
      ]
    }
  ],
  "fieldOverrides": []
}
```

### Single-field indexes (automatic)

The remaining queries use Firestore's automatic ascending single-field indexes (which include `__name__` ascending as the deterministic tie-breaker) and require no manual index deployment:

- `dueCheckouts`: `payments_core_checkouts` on `nextCheckAtMs` (`ASC`)
- `dueEffects`: `payments_core_effects` on `dueAtMs` (`ASC`)
- `openHolds`: `payments_core_payments` on `openHoldAtMs` (`ASC`)
- `dueSubscribers`: `payments_core_subscribers` on `nextCheckAtMs` (`ASC`)
- `duePending`: `payments_core_pending` on `nextCheckAtMs` (`ASC`)

## Subscription scans

Use `@nehorai/payments` 0.9.1 or later for bounded renewal scans. The worker
splits pending renewals before calling `commit` and saves the cursor with the last
batch. A failed batch leaves the previous cursor available for replay. Each
adapter commit remains atomic. Order review data is stored in the subscriber
JSON and needs no additional index or migration.

## Testing

```bash
pnpm test           # Unit tests (emulator tests skip when FIRESTORE_EMULATOR_HOST is unset)
pnpm test:emulator  # Full conformance suite + parallel transaction tests against the Firestore emulator (requires Java + firebase-tools)
```

## License

MIT
