---
"@nehorai/payments": patch
---

Record the payment method of an admitted renewal on the subscription instead of raising `method_changed` on every renewal. Replacing a card is an ordinary act of the customer. The standing order keeps the terms it was created with. The `method_changed` alert reason is removed.
