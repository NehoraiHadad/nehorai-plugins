---
"@nehorai/payments": minor
"@nehorai/payments-paypal": minor
"@nehorai/payments-firestore": minor
"@nehorai/payments-postgres": minor
---

Add account-routed PayPal credit pack capture, durable webhook and order evidence, and manual refund and chargeback controls. Apply Postgres migration 0004 before enabling this version. Custom storage implementations need the new event and read mark queries.
