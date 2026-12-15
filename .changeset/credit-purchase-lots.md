---
"@nehorai/credits-drizzle": minor
---

Add optional purchase and subscription lots, reservation draws and idempotent lot reversals on Postgres. Apply the shipped SQL and enable lotLedger on all writers to use them. Find packs by payment reference and subscription cycles by grant key. Existing balances can be backfilled explicitly or on their next write.
