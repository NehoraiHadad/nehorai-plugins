---
"@nehorai/payments": patch
"@nehorai/payments-firestore": patch
---

Keep ambiguous standing orders under review until terminal reads or a recorded operator decision. Track matching items during creation, reconcile late create responses with list reads, and allow documented resolution of missing bound orders. Preserve conflicting recurring item ids across renewal scan retries. Batch renewal scans within the Firestore transaction limit and checkpoint only after all rows are stored.
