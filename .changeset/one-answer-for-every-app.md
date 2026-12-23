---
'@nehorai/payments': minor
---

The core answers what apps used to work out for themselves.

- `Settlement.state` says what a return page shows (`open`, `unreachable`, `confirming`, `held`, `paid`, `unpaid`) for
  every provider and kind of order. It replaces `Settlement.capturing`.
- `confirmCapture` and `canGrant` answer for a payment of every provider, so a handler asks them before each new grant
  and names no provider. `returnReported(paymentKey, reader)` says whether the provider told of money going back.
- `subscriberProblems(reader, subscriber, nowMs)` lists the orders and agreements a person must look at, and
  `isSubscriberProblem(alert)` says which alerts belong in that queue.
- `periodDelivery(reader, paymentKey)`, which replaces `lastDeliveryId`, `canCancel(sub)`, `stillRenews(sub)`, `agreementUndecided(agreement, sinceMs)`,
  `agreementProblem(agreement)`, `stopCause(stop)`, `stoppedAtMs(stop)`, `refundRecordable(fact)` and
  `chargebackRecordable(fact, reversals)`.
- `RecurringItem.canceledBy: 'customer'` is how an adapter says that the customer canceled at the provider. The stop is
  recorded as `customer_at_provider`. Stops stored as `customer_at_sumit` are still read.
- A PayPal page may be opened for any kind of one-time order, not only `credit_pack`.
