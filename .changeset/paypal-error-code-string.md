---
"@nehorai/payments-paypal": patch
---

`getSubscription` failures report `errorCode` as PayPal's error `name` only when it is a non-empty string; otherwise the HTTP status. A body like `{"name":123}` used to return a number typed as a string, and `{"name":""}` an empty code.

Error messages likewise use only non-empty string fields of the PayPal error body (`message`, the first detail, `name`), and fall back to `PayPal request failed (HTTP <status>)`.
