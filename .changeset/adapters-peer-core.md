---
"@nehorai/payments-sumit": minor
"@nehorai/payments-paypal": minor
"@nehorai/payments-nextjs": minor
"@nehorai/payments-il": minor
"@nehorai/payments-stripe": minor
"@nehorai/payments-drizzle": minor
---

`@nehorai/payments` is now a **peer** dependency (`^0.3.0`) instead of a dependency, so an app installs one copy of the core. Breaking: add `@nehorai/payments` to the app's own `dependencies`, and upgrade every `@nehorai/payments*` package together.
