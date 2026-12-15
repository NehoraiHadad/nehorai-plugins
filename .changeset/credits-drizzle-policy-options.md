---
"@nehorai/credits-drizzle": minor
---

Support `CreditPolicyOptions` for monthly resets and subscription expiry.
A reset can keep the spendable balance, store a zero limit, or skip all writes.
Rerun `runCreditsV2Migration` and upgrade all workers before enabling policies
so credits retained for outstanding holds expire when those holds are released.
