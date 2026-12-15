import { toDate } from "../utils.js";

/**
 * Records in the order they were stored, most recent first. `createdAt` has millisecond
 * precision, so records of one millisecond tie; the order they were stored in decides those.
 */
export function newestFirst<T extends { createdAt: string }>(stored: readonly T[]): T[] {
  // The sort is stable: reversed first, a tie keeps the later record ahead.
  return [...stored].reverse().sort((a, b) => toDate(b.createdAt).getTime() - toDate(a.createdAt).getTime());
}
