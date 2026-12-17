---
"@nehorai/payments": patch
"@nehorai/payments-firestore": patch
---

Keep ambiguous standing orders under review until terminal reads or a recorded operator decision. Batch renewal scans within the Firestore transaction limit and checkpoint only after all rows are stored.
