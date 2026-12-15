---
"@nehorai/credits-drizzle": minor
---

Add optional purchase lots, reservation draws and idempotent lot reversals on Postgres. Apply the shipped SQL and enable lotLedger on all writers to use them. Existing balances can be backfilled explicitly or on their next write.
