---
"@nehorai/payments": minor
---

Custom providers must replace the single-checkout `observe` with `observe(checkouts: readonly Checkout[]): Promise<CheckoutObservation[]>`. Return results in input order without throwing. Each sweep reads one batch per merchant account and commits each checkout independently. Single settlements pass one element.

Run `runDue` every five minutes and settle returns and webhooks immediately. Checks are due at 5, 15 and 30 minutes, 2 and 6 hours, then 1, 3 and 7 days through expiry inclusive. Only the sweep maintains key activity, after queued effects. Definitive page refusals queue a separate daily alert after closing.

Replace `sweepEveryMs` with `afterOpenMs` and `lateWatchEveryMs` plus `lateWatchForMs` with `lateWatchMs` in custom checkout policies. Use ascending millisecond offsets. Pass custom policy to `recordPage` as its fifth argument. Handle `provider_rejected` alerts and add `providerActivity` to custom record stores. Upgrade payments adapters together. Providers implementing `keepAlive()` must supply `account`. The default idle interval is 100 days, configurable with `keepAliveAfterMs` or disabled with `false`.
