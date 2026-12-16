---
"@nehorai/payments-sumit": minor
---

A payment made elsewhere in the SUMIT company no longer keeps a checkout open. A payment without our reference counts as possibly ours only when it may have moved money, belongs to no standing order, shows no other identifier (Hebrew text is another identifier), and is of exactly the checkout's total or of an amount that cannot be read. Rows that cannot be read whole (not by card, in instalments) are judged by the same parts. Before, one manual charge in the company kept every unpaid order in its window open.

A payment that an earlier listing showed as ours, and a later one shows as not ours, is reported `unsure` to the payments core and is never granted on the earlier sight of it.

Breaking for code that reads `CheckoutPayments` itself: `unreadable` and `unreadableIds` are replaced by `unread` (each unread row and whether it may be ours), and `elsewhereIds` is new. `checkoutOutcome` returns `unknown` for a listing without them, and when the expected total is not one a page can ask for.
