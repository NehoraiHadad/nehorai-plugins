/**
 * What a SUMIT listing proves about an operation we sent. Pure functions, no I/O.
 *
 * Each listed object is in one of three states:
 * - proven: it carries our reference, an operation key no other operation uses, in a field the
 *   official schema documents for that purpose. Only a positive echo proves anything.
 * - possible: nothing rules it out. Every object is possible unless a field with VERIFIED meaning
 *   contradicts it.
 * - contradicted: a field with verified meaning shows it is not ours.
 *
 * Two questions are kept apart: "may this be ours?" (possible) and "is it proven ours?" (proven).
 * An unreadable or unverified field never moves an object into proven or into contradicted.
 *
 * What is verified today (swagger: https://api.sumit.co.il/swagger/v1/swagger.json, the June
 * 2026 copy; docs/sandbox-checklist.md lists what is not):
 * - `Typed.Payment` has no field that carries a reference we send. No payment is ever proven
 *   ours, and no payment field has verified meaning for exclusion (amount and VAT, currency,
 *   customer matching are all UNVERIFIED). So a payment listing proves absence only when it is
 *   complete, readable and empty.
 * - `ChargeRecurringItem.Description` (request) and `RecurringCustomerItem.Description` (response)
 *   are both documented as the "Recurring record description". An item whose Description is our
 *   reference is proven ours. That SUMIT echoes it unchanged is UNVERIFIED, so an item with another
 *   description is only contradicted once some item in the same listing has echoed our
 *   reference; until then it stays possible.
 */
import type { Lookup } from '@nehorai/payments';

/** How much of the listing was seen. */
export interface ListingCoverage {
  /** SUMIT said there was nothing more to list. */
  complete: boolean;
  /** Rows that could not be read: each may be ours. */
  unreadable: number;
}

/** The lookup result that the evidence supports, and nothing stronger. */
export function decideLookup<T>(coverage: ListingCoverage, proven: readonly T[], possible: readonly T[]): Lookup<T> {
  const candidates = [...proven, ...possible];
  if (proven.length > 1) return { status: 'unknown', reason: `${proven.length} objects carry this reference`, candidates };
  if (!coverage.complete) return { status: 'unknown', reason: 'the listing is incomplete', candidates };
  if (coverage.unreadable > 0) return { status: 'unknown', reason: `${coverage.unreadable} row(s) could not be read`, candidates };
  if (possible.length > 0) {
    return { status: 'unknown', reason: `${possible.length} object(s) without proof either way may be ours`, candidates };
  }
  if (proven.length === 1) return { status: 'found', value: proven[0] };
  return { status: 'proven_absent' };
}

/** Payments: none can be proven ours or ruled out (see above), so every readable one is possible. */
export function classifyPayments<T>(payments: readonly T[]): { proven: T[]; possible: T[] } {
  return { proven: [], possible: [...payments] };
}

/**
 * Standing orders, by `Description`. Once one item echoes our reference, the echo is shown to
 * work, and an item with another non-empty description is contradicted. An item with no
 * description is always possible.
 */
export function classifyRecurringItems<T extends { description: string | null }>(
  reference: string,
  items: readonly T[]
): { proven: T[]; possible: T[] } {
  const proven = items.filter((i) => i.description === reference);
  const undescribed = items.filter((i) => i.description === null);
  const described = items.filter((i) => i.description !== null && i.description !== reference);
  return { proven, possible: proven.length > 0 ? undescribed : [...undescribed, ...described] };
}
