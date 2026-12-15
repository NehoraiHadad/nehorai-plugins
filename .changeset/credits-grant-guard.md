---
"@nehorai/credits-firestore": minor
---

A grant can be refused by a document of the caller's. `addCreditsIdempotent`, `grantSubscriptionCycle`, `addCreditsAtomic` and `initializeUserCredits` take `unlessExists: DocumentReference`, read in the grant's own transaction before any write. When that document exists the call throws the new `GrantBlockedError` and writes nothing, so a grant cannot land on an account whose deletion has begun, even when the two run at the same moment. A repeat of a grant that already landed still returns `replayed`. Calls without the option are unchanged.
