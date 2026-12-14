---
"@nehorai/payments": patch
---

Every entry point (`@nehorai/payments`, `/utils`, `/factory`, `/services`, ...) now shares one instance of module state. Before, each entry bundled its own copy, so a signature verifier registered through the root was not seen through `/utils`, and services created through the root were missing from `/factory`.
