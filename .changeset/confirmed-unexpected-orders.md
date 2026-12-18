---
'@nehorai/payments': patch
---

Recheck unexpected standing orders daily until the provider confirms they can no longer bill. Missing items keep their alerts open. Raise a new alert if an ended order can bill again, even without a resume request.
