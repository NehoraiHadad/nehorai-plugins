---
"@nehorai/credits-firestore": minor
---

Add an optional async `checkGrant` to `addCreditsIdempotent` for reading additional documents in the credit transaction. Replays and conflicts skip the check.
