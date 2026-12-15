---
"@nehorai/payments-sumit": patch
---

`SumitDocumentProvider` reads a document date whose offset has no colon (`+0300`) as the instant it names, as 0.10.0 did.
