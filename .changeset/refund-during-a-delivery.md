---
'@nehorai/payments': patch
---

A provider-billed subscription now loses its access when its whole payment is refunded while the app's grant has no
recorded answer yet. The refund assumed that nothing had been granted, so the paid-until date the app had already
written stayed. `periodPaid` is therefore also called for such a payment: an earlier grant is replayed and its period
ends at once, and a new grant must be refused, as `canGrant` already answers.
