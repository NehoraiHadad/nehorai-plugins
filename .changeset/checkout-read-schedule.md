---
"@nehorai/payments": minor
---

Implement `observe(checkouts: readonly Checkout[]): Promise<(checkout: Checkout) => Promise<CheckoutObservation>>`. Read the account listing once. Fetch details only when called for a checkout. The sweep checks its deadline, claims, judges and commits one checkout at a time. Single settlements pass one element. Stamp observations at listing start. Return `unreadable` on failure. Set `complete: false, truncated: true` only when a page is missing. Contradictions alone still go to manual review.

Run `runDue` every five minutes and settle returns and webhooks immediately. Checks are due at 5, 15 and 30 minutes, 2 and 6 hours, then 1, 3 and 7 days through expiry inclusive. Only the sweep maintains key activity, after queued effects. Definitive page refusals queue a separate daily alert after closing.

Replace `sweepEveryMs` with `afterOpenMs` and `lateWatchEveryMs` plus `lateWatchForMs` with `lateWatchMs` in custom checkout policies. Use ascending millisecond offsets. Pass custom policy to `recordPage` as its fifth argument. Handle `provider_rejected` alerts and add `providerActivity` to custom record stores. Upgrade payments adapters together. Providers implementing `keepAlive()` must supply `account`. The default idle interval is 100 days, configurable with `keepAliveAfterMs` or disabled with `false`.
