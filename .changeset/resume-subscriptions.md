---
"@nehorai/payments": minor
"@nehorai/payments-sumit": minor
"@nehorai/payments-firestore": patch
---

Allow subscribers to undo a user cancellation before paid access expires. SubscriptionProvider now requires activePaymentMethod. SUMIT reads the current method before scheduling the replacement on the original renewal date. Update the Firestore peer range for payments 0.10. Existing subscriber documents need no migration.
