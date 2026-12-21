---
'@nehorai/payments': minor
---

`Settlement` now has a required `capturing` field: true while a capture this checkout sent is still unanswered, so the return page can say "confirming" instead of "could not reach the provider".
