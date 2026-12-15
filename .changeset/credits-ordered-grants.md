---
"@nehorai/credits": minor
"@nehorai/credits-drizzle": minor
"@nehorai/credits-firestore": minor
---

Add ordered subscription cycle grants in memory, Drizzle and Firestore. Pass an order
to receive `granted`, `blocked` or `superseded`. Firestore calls without an
order keep their existing outcomes.
Memory and Drizzle reserve the `subscription-grant:` journal key prefix for these grants.
