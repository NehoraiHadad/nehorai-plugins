---
"@nehorai/credits-firestore": minor
---

Add an optional onlyIf predicate to Firestore credit grants. Check the caller's document inside the grant transaction after replay detection and identify the refusing guard on GrantBlockedError.
