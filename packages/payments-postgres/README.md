# @nehorai/payments-postgres

Postgres storage (`SubscriptionStorage` and `PaymentsStorage`) for `@nehorai/payments/core`.
Run the exported SQL files in order, each once, in one transaction, as the migration owner:

- `@nehorai/payments-postgres/sql/0001_payments_core.sql`
- `@nehorai/payments-postgres/sql/0002_payments_subscriptions.sql` only for apps that use subscriptions
- `@nehorai/payments-postgres/sql/0003_payments_reversals.sql`
- `@nehorai/payments-postgres/sql/0004_payments_evidence.sql` for provider events and read marks
- `@nehorai/payments-postgres/sql/0005_payments_undecided_pending.sql` after 0002, for apps that use subscriptions
- `@nehorai/payments-postgres/sql/0006_payments_subscription_accounts.sql` after 0002, for apps that use subscriptions

Migration 0003 is required even without a reversal handler. Checkout-only apps run 0003 directly after 0001.

Payments 0.9 stores one `providerActivity` record per account with key maintenance
enabled. The existing `payments_core_get` and `payments_core_commit` RPCs read and
claim it by key and version. No additional SQL migration, RPC or backfill is needed.

Keep `payments_core` outside PostgREST's exposed schemas.
Only the `public.payments_core_*` functions need to be reachable (fifteen for checkout only, eighteen with subscriptions).

The functions use `SECURITY DEFINER` so the server can call them without access
to the table. They run as its owner with an empty search path. RLS is enabled
without policies. On plain Postgres, create `service_role` before migrating
and use that role for the app. If it is absent, only the owner and privileged
administrators can call the functions by default.

```ts
import { createPostgresPaymentsStorage } from '@nehorai/payments-postgres'
```

Supply `call(fn: string, args: Record<string, unknown>): Promise<unknown>`.
Return the decoded result and throw on database errors. A commit returning
`false` means a version conflict. Read again and recompute the writes.

## Granting credits

After positive capture confirmation, use a dedicated, idle node-postgres client
for the whole transaction. Never pass a pool or issue independent HTTP RPCs.
Check saved answers first. For a new grant the critical section looks like this.

```ts
import { runPostgresGrantTransaction } from '@nehorai/payments-postgres'

const client = await pool.connect()
try {
  await runPostgresGrantTransaction(client, async reader => {
    if (!(await runtime.canGrant(paymentKey, reader))) return
    await grantCreditsOnce(client, paymentKey)
  })
} finally {
  client.release()
}
```

The helper uses repeatable read and locks existing payment and checkout rows.
Migration 0004 makes evidence writes update per-account order and capture guards,
including each capture in a dispute. The helper updates the same guards before
commit so even a previously empty query detects intervening inserts. Retry the
entire transaction on serialization failure (40001) or deadlock (40P01).
An open read mark also requires a later retry. Keep all effects transactional.

## Supabase JS

Use a server-only service role client. Pass the records array as JSON directly.
PostgREST returns an array for each set-returning function.

```ts
const storage = createPostgresPaymentsStorage(async (fn, args) => {
  const { data } = await supabase.rpc(fn, args).throwOnError()
  return data
})
```

## Drizzle with node-postgres

Bind the records array as a single JSON string cast to `jsonb` so the driver
doesn't encode it as a Postgres array. The list functions return
`SETOF jsonb`. Collect all their rows, including zero rows for an empty list.

```ts
import { sql } from 'drizzle-orm'

const lists = new Set([
  'payments_core_unhandled_events',
  'payments_core_order_events',
  'payments_core_open_marks',
  'payments_core_stale_marks',
  'payments_core_due_checkouts',
  'payments_core_due_effects',
  'payments_core_open_holds',
  'payments_core_subscribers_with_open_owed',
  'payments_core_due_subscribers',
  'payments_core_due_pending',
  'payments_core_due_reversals',
  'payments_core_reversals_for_payment',
  'payments_core_subscribers_by_customer',
  'payments_core_undecided_pending',
])
const bind = (args: Record<string, unknown>) => sql.join(
  Object.entries(args).map(([key, value]) => {
    const param = key === 'records' ? sql`${JSON.stringify(value)}::jsonb` : sql`${value}`
    return sql`${sql.identifier(key)} => ${param}`
  }), sql`, `
)

const storage = createPostgresPaymentsStorage(async (fn, args) => {
  const { rows } = await db.execute(sql`select public.${sql.identifier(fn)}(${bind(args)}) as value`)
  return lists.has(fn) ? rows.map(row => row.value) : rows[0]!.value
})
```

## Tests

After building the workspace dependencies, run `pnpm --filter @nehorai/payments-postgres test`.
Set `PAYMENTS_TEST_DATABASE_URL` to a disposable Postgres database with a test
administrator who can create and assume roles. The suite creates its schema,
the RPCs and any missing test roles, and removes them afterwards. It samples
25 orders per story and also races commits on two connections.

With the URL unset the storage suite uses in-memory PGlite without Supabase roles.
Its single session cannot test cross-connection locking or deadlocks. The role
checks run on Postgres. Neither target runs PostgREST.
