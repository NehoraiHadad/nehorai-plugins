import { DAY, HOUR } from './periods.js';
import type { Checkout } from './records.js';

const MINUTE = 60_000;

export interface CheckoutPolicy {
  /** Due times from opening, while payable. All offset lists are ascending, in milliseconds. */
  afterOpenMs: readonly number[];
  /** Due times from expiry while the checkout is still open. */
  afterExpiryMs: readonly number[];
  /** How long after expiry a listing must be read to prove there is no payment. */
  closeAfterMs: number;
  /** Without a complete listing for this long, a person is told. */
  incompleteAlertAfterMs: number;
  /** Due times from expiry once paid or closed. The last offset ends the watch. */
  lateWatchMs: readonly number[];
}

export const DEFAULT_CHECKOUT_POLICY: Readonly<CheckoutPolicy> = Object.freeze({
  afterOpenMs: Object.freeze([5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, DAY, 3 * DAY, 7 * DAY]),
  afterExpiryMs: Object.freeze([15 * MINUTE, 60 * MINUTE]),
  closeAfterMs: 60 * MINUTE,
  incompleteAlertAfterMs: 3 * HOUR,
  lateWatchMs: Object.freeze([DAY, 3 * DAY, 7 * DAY]),
});

function watchStart(page: Checkout['page']) {
  return Math.max(page.expiresAtMs, page.ownerDecidedAtMs ?? page.expiresAtMs);
}

export function watchEnd(page: Checkout['page'], policy: CheckoutPolicy) {
  return watchStart(page) + (policy.lateWatchMs.at(-1) ?? policy.closeAfterMs);
}

// A return, webhook or slow listing covers only the slots due when the read began.
// The temporary lease in nextCheckAtMs is never a cursor into the schedule.
export function nextOpenCheck(page: Checkout['page'], readAtMs: number | null, policy: CheckoutPolicy) {
  const { openedAtMs, expiresAtMs } = page;
  const after = readAtMs ?? openedAtMs;
  for (const offset of policy.afterOpenMs) {
    const at = openedAtMs + offset;
    if (at > after && at <= expiresAtMs) return at;
  }
  for (const offset of policy.afterExpiryMs) {
    if (expiresAtMs + offset > after) return expiresAtMs + offset;
  }
  return expiresAtMs + policy.closeAfterMs;
}

export function nextCheck(checkout: Checkout, nowMs: number, reschedule: boolean, undecided: boolean, policy: CheckoutPolicy): number | null {
  const { page, lastReadAtMs, lastReadComplete, nextCheckAtMs } = checkout;
  const open = checkout.state === 'opening' || checkout.state === 'open';
  const retry = nowMs + (open ? 5 * MINUTE : DAY);
  const uncertain = undecided || !lastReadComplete;
  if (!reschedule || lastReadAtMs === null) {
    // An older listing may add an undecided payment, even after the watch ended.
    return uncertain ? Math.min(nextCheckAtMs ?? retry, retry) : nextCheckAtMs;
  }
  if (open) {
    const scheduled = nextOpenCheck(page, lastReadAtMs, policy);
    if (scheduled <= lastReadAtMs) return retry;
    return uncertain ? Math.min(scheduled, retry) : scheduled;
  }
  if (checkout.closedReason === 'not_opened') return uncertain ? retry : null;
  for (const offset of policy.lateWatchMs) {
    const at = watchStart(page) + offset;
    if (at > lastReadAtMs) return uncertain ? Math.min(at, retry) : at;
  }
  return uncertain ? retry : null;
}
