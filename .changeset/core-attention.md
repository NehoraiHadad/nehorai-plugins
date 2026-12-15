---
"@nehorai/payments": minor
"@nehorai/payments-firestore": minor
"@nehorai/payments-postgres": minor
"@nehorai/payments-drizzle": patch
"@nehorai/payments-il": patch
"@nehorai/payments-nextjs": patch
"@nehorai/payments-paypal": patch
"@nehorai/payments-stripe": patch
"@nehorai/payments-sumit": patch
---

Require the frozen price for held deliveries and remove the amount override. Check the new result.ok on resolveHold and admitHeld. Identify alerts, notify operators of new obligations and expose openHolds and openOwed on the runtime. Subscription stores must implement subscribersWithOpenOwed. Use the updated Postgres migration 0003 and index existing Firestore subscribers with open obligations.
