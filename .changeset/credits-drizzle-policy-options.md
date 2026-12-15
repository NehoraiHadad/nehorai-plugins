---
"@nehorai/credits-drizzle": minor
---

Support `CreditPolicyOptions` for monthly resets and subscription expiry.
A reset can keep the spendable balance, store a zero limit, or skip all writes.
Run `runCreditsV2Migration` before deploying this version. Without the nullable
`credit_balances.expired_backing` column, every balance read fails, even without
policies. Upgrade all workers before enabling policies.
