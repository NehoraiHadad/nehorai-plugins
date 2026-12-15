---
"@nehorai/credits-drizzle": minor
---

Support `CreditPolicyOptions` for monthly resets and subscription expiry.
A reset can keep the spendable balance, store a zero limit, or skip all writes.
Run `runCreditsV2Migration` before deploying this version. Every balance read
requires both nullable columns on `credit_balances`, `expired_backing` and
`last_grant_order`. Upgrade all workers before enabling policies or ordered grants.
