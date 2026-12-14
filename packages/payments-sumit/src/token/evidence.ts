/**
 * What a SUMIT listing proves about an operation we sent. Pure functions, no I/O.
 *
 * Each listed object is in one of three states:
 * - proven: it carries our reference, an operation key no other operation uses, in a field the
 *   official schema documents for that purpose. Only a positive echo proves anything, and it
 *   proves only that object.
 * - possible: nothing rules it out. Every object is possible unless a field whose meaning is in
 *   {@link SUMIT_VERIFIED} rules it out.
 * - ruled out: such a verified field shows it is not ours.
 *
 * Two questions stay apart: "may this be ours?" and "is this proven ours?". An unreadable or
 * unverified field never moves an object into proven or out of possible, and what one object
 * shows is never used to judge another.
 *
 * The lookup result describes the listing as it is now. Whether \`proven_absent\` permits a
 * create is the core's lookupPermitsCreate, under rule N2 (SUMIT documents no visibility bound).
 *
 * Sources: the official swagger, https://api.sumit.co.il/swagger/v1/swagger.json (the June 2026
 * copy). docs/sandbox-checklist.md lists what the test organization must show.
 * - \`Typed.Payment\` has no field that returns a reference we send: no payment is ever proven
 *   ours, and with nothing verified, no payment is ruled out.
 * - \`ChargeRecurringItem.Description\` (request) and \`RecurringCustomerItem.Description\`
 *   (response) are both the "Recurring record description": an item whose Description is our
 *   reference is proven ours. Whether SUMIT keeps every description unchanged is not verified,
 *   so an item with another description stays possible.
 */
import type { Lookup } from '@nehorai/payments';

/**
 * Provider behaviour the evidence rules may rely on to rule an object out. Each entry is false
 * until the sandbox checklist records it (with the date) and a test pins the new rule; turning
 * one on is a reviewed code change, never configuration.
 */
export const SUMIT_VERIFIED = Object.freeze({
  /** SUMIT returns every standing order's Description exactly as it was sent. */
  recurringDescriptionKept: false,
});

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
 * Standing orders, by \`Description\`: an item whose Description is our reference is proven. Any
 * other item is possible, unless SUMIT_VERIFIED.recurringDescriptionKept, when another non-empty
 * description rules it out. An item without a description is always possible.
 */
export function classifyRecurringItems<T extends { description: string | null }>(
  reference: string,
  items: readonly T[],
  verified: { recurringDescriptionKept: boolean } = SUMIT_VERIFIED
): { proven: T[]; possible: T[] } {
  const proven = items.filter((i) => i.description === reference);
  const others = items.filter((i) => i.description !== reference);
  const possible = verified.recurringDescriptionKept ? others.filter((i) => i.description === null || i.description.trim() === '') : others;
  return { proven, possible };
}
