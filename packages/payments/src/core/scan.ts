import type { Listing } from '../types/provider-result.js';
import { seeAgain } from './decide.js';
import { alertEffect } from './effects.js';
import { DAY, HOUR, nextMorning } from './periods.js';
import { accountId } from './provider.js';
import { parseCheckoutReference, paymentKey, type PaymentsRecord, type ProviderAccount } from './records.js';
import { hasCustomer } from './storage.js';
import type { PendingPayment, RenewalRow, Scan, Subscriber } from './subscriptions.js';

/** One scan per account. */
export const scanId = accountId;

export function startScan(account: ProviderAccount, now: number): Scan {
  return {
    type: 'scan',
    id: scanId(account),
    version: 1,
    account,
    startedAtMs: now,
    completeThroughMs: now,
    historyCursorMs: now,
    nextHistoryAtMs: now + 7 * DAY,
    incompleteSinceMs: null,
    nextCheckAtMs: nextMorning(now, 540),
  };
}

export function scanWindows(scan: Scan, now: number) {
  const weekly = now >= scan.nextHistoryAtMs;
  const windows = [{ fromMs: Math.min(scan.completeThroughMs - 7 * DAY, weekly ? now - 45 * DAY : now), throughMs: now }];
  if (weekly && now - 45 * DAY > scan.startedAtMs) {
    const throughMs = scan.historyCursorMs <= scan.startedAtMs ? now - 45 * DAY : scan.historyCursorMs;
    const width = Math.ceil((now - scan.startedAtMs) / 13);
    windows.push({ fromMs: Math.max(scan.startedAtMs, throughMs - width), throughMs });
  }
  return windows;
}

/** The cursor moves in the same commit as the last rows it covers. */
export function scanPayments(before: Scan, listing: Listing<RenewalRow>, customers: Subscriber[], pending: PendingPayment[], now: number) {
  const scan = { ...before, version: before.version + 1 };
  const writes: PaymentsRecord[] = [scan];
  const rows = new Map<string, PendingPayment>();
  let ignored = 0;
  for (const row of listing.items) {
    const { payment, recurringItemIds, shown, reference } = row;
    const { customerId, paymentId } = payment;
    const customer = customerId ? customers.find((s) => hasCustomer(s, scan.account, customerId)) : undefined;
    if (!customerId || !customer || (!recurringItemIds.length && parseCheckoutReference(customer.app, reference))) {
      ignored++;
      continue;
    }
    const key = paymentKey(scan.account, paymentId);
    const previous = pending.find((p) => p.id === key);
    if (previous?.nextCheckAtMs === null) continue;
    const prior = rows.get(key) ?? previous;
    const seen = seeAgain(prior?.seen, payment, shown, now);
    const next: PendingPayment = {
      type: 'pending',
      id: key,
      version: (previous?.version ?? 0) + 1,
      account: scan.account,
      customerId,
      seen,
      unattributedAlerted: previous?.unattributedAlerted ?? false,
      recurringItemIds: [...new Set([...(prior?.recurringItemIds ?? []), ...recurringItemIds])],
      firstSeenAtMs: previous?.firstSeenAtMs ?? now,
      nextCheckAtMs: now,
    };
    rows.set(key, next);
  }
  writes.push(...rows.values());
  if (listing.complete) {
    scan.completeThroughMs = now;
    scan.incompleteSinceMs = null;
    scan.nextCheckAtMs = nextMorning(now, 540);
    if (now >= scan.nextHistoryAtMs) {
      scan.historyCursorMs = scanWindows(before, now)[1]?.fromMs ?? scan.startedAtMs;
      scan.nextHistoryAtMs = now + 7 * DAY;
    }
  } else {
    scan.incompleteSinceMs ??= now;
    scan.nextCheckAtMs = now + HOUR;
    const threshold = scan.incompleteSinceMs + 3 * HOUR;
    if (now < threshold) scan.nextCheckAtMs = Math.min(scan.nextCheckAtMs, threshold);
    else if (before.nextCheckAtMs <= threshold)
      writes.push(
        alertEffect(
          `scan:${scan.id}:${scan.incompleteSinceMs}`,
          { reason: 'listing_incomplete', checkoutId: null, paymentId: null, detail: scan.id },
          now
        )
      );
  }
  return { scan, writes, ignored };
}
