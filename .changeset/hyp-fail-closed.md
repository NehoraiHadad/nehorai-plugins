---
"@nehorai/payments-il": patch
---

Hyp webhook verification fails closed. `HypProvider.validateWebhookSignature` returned `!!webhookSecret` and `HypWebhookHandler.validateSignature` accepted any non-empty signature, so a forged success callback passed. Both now always return `false`, because this package cannot verify Hyp callbacks offline; confirm a Hyp payment by querying the transaction. `HypConfig.webhookSecret` is deprecated and has no effect.
