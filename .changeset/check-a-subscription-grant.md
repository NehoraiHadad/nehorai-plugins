---
'@nehorai/credits-firestore': minor
---

`grantSubscriptionCycle` accepts `checkGrant`, as `addCreditsIdempotent` does: a caller's own
transaction reads that must hold for a new grant, for example that no refund of the payment was
recorded. It runs after `unlessExists` and `onlyIf`, never on a replay, and a throw aborts the grant
with nothing written.
