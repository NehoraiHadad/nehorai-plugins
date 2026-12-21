---
'@nehorai/payments': minor
---

Every runtime call now runs the effects it just committed before it returns, the way a checkout
already ran its delivery. An owner-recorded refund or chargeback calls `refunds.reversed` at once,
an unmatched PayPal webhook sends its owner alert at once, a hold resolved as fulfilled delivers at
once, and a cancel, subscription change or daily check sends its close or alerts at once, instead of
waiting for the next `runDue`. This only runs work a committed decision already created; it creates no
new decisions. It is best effort: if a handler throws, the call still returns its committed result,
the effect stays due and `runDue` retries it. An effect still runs at most once at a time (the claim
lease), and a replayed call that commits nothing runs nothing. Keep running `runDue`: it remains the
retry path. Handlers now also run inside these calls, so a slow handler makes the call slower.
