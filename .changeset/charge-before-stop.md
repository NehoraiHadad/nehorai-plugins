---
"@nehorai/payments": patch
---

A renewal charged before the stop is admitted even when the subscription ended before we read the payment, unless a newer one was bought. An order found after the end is stopped from the end of the paid time, so its charges stay refunds. A charge that could not be read for a week is held for a person.
