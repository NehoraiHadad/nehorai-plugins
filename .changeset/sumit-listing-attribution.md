---
"@nehorai/payments-sumit": minor
---

A payment made elsewhere in the SUMIT company no longer keeps a checkout open. A payment without our reference counts as possibly ours only when it may have moved money, belongs to no standing order, shows no other identifier (Hebrew text is another identifier), and is of exactly the checkout's total or of an amount that cannot be read. Rows that cannot be read whole (not by card, in instalments) are judged by the same parts. Before, one manual charge in the company kept every unpaid order in its window open.

`CheckoutPayments` has a new required field, `unreadCandidates`, and `unattributed` is now narrowed by `checkoutOutcome`'s expected total. `checkoutOutcome` returns `unknown` when that total is not an amount and a currency.
