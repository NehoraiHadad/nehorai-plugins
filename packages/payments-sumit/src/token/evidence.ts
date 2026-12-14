/**
 * What a SUMIT listing proves about an operation we sent. Pure functions, no I/O.
 *
 * Each listed object is in one of three states:
 * - proven: it carries our reference, an operation key no other operation uses, in a field the
 *   official schema documents for that purpose. Only a positive echo proves anything, and it
 *   proves only that object.
 * - possible: nothing rules it out. Today every object that is not proven is possible: no
 *   field's meaning is verified well enough to rule an object out. Adding such a rule is a
 *   reviewed code change, made only once docs/sandbox-checklist.md records the behaviour.
 *
 * Two questions stay apart: "may this be ours?" and "is this proven ours?". An unreadable or
 * unverified field never moves an object into proven or out of possible, and what one object
 * shows is never used to judge another.
 *
 * The lookup result describes the listing as it is now. Whether `proven_absent` permits a
 * create is the core's lookupPermitsCreate, under rule N2 (SUMIT documents no visibility bound).
 *
 * Sources: the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json (the June 2026
 * copy). docs/sandbox-checklist.md lists what the test organization must show.
 * - `Typed.Payment` has no field that returns a reference we send: no payment is ever proven
 *   ours, and with nothing verified, no payment is ruled out.
 * - `ChargeRecurringItem.Description` (request) and `RecurringCustomerItem.Description`
 *   (response) are both the "Recurring record description": an item whose Description is our
 *   reference is proven ours. Whether SUMIT keeps every description unchanged is not verified,
 *   so an item with another description stays possible.
 */
import type { Lookup } from '@nehorai/payments';

/** How much of the listing was seen. */
export interface ListingCoverage {
  /** SUMIT said there was nothing more to list. */
  complete: boolean;
  /** Rows that could not be read: each may be ours. */
  unreadable: number;
  /** When reading the listing began: the time `proven_absent` describes. */
  listedFrom: Date;
}

/** The lookup result that the evidence supports, and nothing stronger. */
export function decideLookup<T>(coverage: ListingCoverage, proven: readonly T[], possible: readonly T[]): Lookup<T> {
  const candidates = [...proven, ...possible];
  if (proven.length > 1) return { status: 'unknown', reason: `${proven.length} objects carry this reference`, candidates };
  if (coverage.complete !== true) return { status: 'unknown', reason: 'the listing is incomplete', candidates };
  if (coverage.unreadable !== 0) return { status: 'unknown', reason: `${String(coverage.unreadable)} row(s) could not be read`, candidates };
  if (possible.length > 0) {
    return { status: 'unknown', reason: `${possible.length} object(s) without proof either way may be ours`, candidates };
  }
  if (proven.length === 1) return { status: 'found', value: proven[0] };
  if (!(coverage.listedFrom instanceof Date) || !Number.isFinite(coverage.listedFrom.getTime())) {
    return { status: 'unknown', reason: 'the listing has no valid time', candidates };
  }
  return { status: 'proven_absent', listedFrom: new Date(coverage.listedFrom.getTime()) };
}

/** Payments: none can be proven ours or ruled out (see above), so every readable one is possible. */
export function classifyPayments<T>(payments: readonly T[]): { proven: T[]; possible: T[] } {
  return { proven: [], possible: [...payments] };
}

/**
 * Standing orders, by `Description`: an item whose Description is exactly our reference is
 * proven; every other item is possible.
 */
export function classifyRecurringItems<T extends { description: string | null }>(reference: string, items: readonly T[]): { proven: T[]; possible: T[] } {
  return { proven: items.filter((i) => i.description === reference), possible: items.filter((i) => i.description !== reference) };
}
