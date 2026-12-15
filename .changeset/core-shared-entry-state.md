---
"@nehorai/payments": patch
---

The core's process-wide state (signature verifiers, the services singleton, and the deprecated circuit-breaker and routing-engine singletons) is now shared by every entry point (`@nehorai/payments`, `/utils`, `/factory`, `/services`, ...) and by both builds (ESM and CJS). Before, each entry bundled its own copy, and an app that loaded both builds had two: a signature verifier registered through one was not seen through the other, and each created its own services singleton.
