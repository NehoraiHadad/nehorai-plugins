import { providerError, providerOk, type ReadResult } from '@nehorai/payments';
import { attemptsToRead, classifyCheckoutPayments, referenceKey, unreadRow, withWholePayment } from './checkout.js';
import { JsonObject, field, unknownKeys, type JsonTree } from './json.js';
import { partialRenewal, readPayment } from './payment.js';
import { datedWithin, readId, valueOrNull } from './read.js';
import type { AccountPayments, CheckoutPayments, SumitBillingPayment, UnreadRow } from './types.js';

/** swagger payments/list: "Add 1000 to StartIndex to request the next page". */
const PAGE_ROWS = 1000;

/** A payments/list Data: exactly { Payments: [...], HasNextPage: boolean }, or null. */
function listPage(data: JsonTree | undefined): { rows: JsonTree[]; next: boolean } | null {
  if (!(data instanceof JsonObject) || unknownKeys(data, ['Payments', 'HasNextPage']).length > 0) return null;
  const rows = field(data, 'Payments');
  const next = field(data, 'HasNextPage');
  return Array.isArray(rows) && typeof next === 'boolean' ? { rows, next } : null;
}

export function timeOf(d: unknown): number | null {
  try {
    const t = Date.prototype.getTime.call(d);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

type Row = { index: number; id: string | null; at: number | null; data: { payment: SumitBillingPayment } | { raw: JsonTree } };
interface Listing {
  listedFrom: Date;
  window: { from: Date; to: Date };
  rows: Row[];
  duplicates: Set<string>;
  complete: boolean;
  /** Not every page was read. An incomplete listing can also be whole but contradictory. */
  truncated: boolean;
}

function parseRow(raw: JsonTree, index: number, from: number, to: number): Row {
  const result = readPayment(raw);
  const fieldOf = (name: string) => raw instanceof JsonObject ? field(raw, name) : undefined;
  const id = result.ok ? result.payment.paymentId : valueOrNull(readId(fieldOf('ID')));
  const date = result.ok ? result.payment.date : fieldOf('Date');
  // A missing, ambiguous or out-of-range date contradicts the request itself. Keep it in every view.
  const at = typeof date === 'string' && datedWithin(date, from, to) ? Date.parse(date) : null;
  return { index, id, at, data: result.ok ? { payment: result.payment } : { raw } };
}

export async function readListing(
  from: number | null, to: number | null, maxPages: number,
  request: (body: Record<string, unknown>) => Promise<ReadResult<JsonTree | undefined>>
): Promise<ReadResult<Listing>> {
  if (from === null || to === null || from > to) return providerError('invalid_request', 'from and to must be valid dates with from <= to');
  if (!Number.isInteger(maxPages) || maxPages < 1) return providerError('invalid_request', 'maxPages must be a positive integer');
  const window = { from: new Date(from), to: new Date(to) };
  const range = { Date_From: window.from.toISOString(), Date_To: window.to.toISOString() };
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const rows: Row[] = [];
  const listing = { listedFrom: new Date(), window, rows, duplicates, complete: false, truncated: true };
  for (let index = 0; index < maxPages; index++) {
    const result = await request({ ...range, StartIndex: index * PAGE_ROWS });
    const page = result.ok ? listPage(result.value) : null;
    if (!page) {
      if (index === 0) return result.ok ? providerError('unavailable', 'SUMIT payments/list: Data is not { Payments, HasNextPage }') : result;
      break; // Keep earlier candidates, but a missing page makes every view incomplete.
    }
    let invalidDate = false;
    for (const raw of page.rows) {
      const row = parseRow(raw, rows.length, from, to);
      rows.push(row);
      if (row.at === null) invalidDate = true;
      if (row.id === null) continue;
      if (seen.has(row.id)) duplicates.add(row.id);
      seen.add(row.id);
    }
    if (page.rows.length > PAGE_ROWS) break;
    if (!page.next) {
      listing.truncated = index > 0 && page.rows.length === 0;
      listing.complete = !listing.truncated && !invalidDate;
      break;
    }
    if (invalidDate) break;
    // Only a full, non-overlapping page can be continued at the next offset.
    if (page.rows.length !== PAGE_ROWS || duplicates.size) break;
  }
  return providerOk(listing);
}

export function accountListing({ listedFrom, window, rows, duplicates, complete }: Listing): AccountPayments {
  const payments: SumitBillingPayment[] = [];
  const unreadableIds: string[] = [];
  const partial: NonNullable<AccountPayments['partial']> = [];
  for (const { data, id } of rows) {
    if ('payment' in data) payments.push(data.payment);
    else {
      if (id !== null) unreadableIds.push(id);
      const renewal = data.raw instanceof JsonObject && partialRenewal(data.raw);
      if (renewal) partial.push(renewal);
    }
  }
  return {
    listedFrom, window, complete: complete && !duplicates.size, payments, unreadableIds,
    unreadable: rows.length - payments.length, ...(partial.length ? { partial } : {}),
  };
}

// Only a readable, unique identifier can rule a row out before judging a checkout.
// Keep every version of a duplicate ID together, including versions naming another page.
export function indexCheckouts(listing: Listing) {
  const common: Row[] = [];
  const named = new Map<string, Row[]>();
  for (const row of listing.rows) {
    const key = 'payment' in row.data ? referenceKey(row.data.payment.reference) : null;
    if (!key || (row.id !== null && listing.duplicates.has(row.id))) {
      common.push(row);
    } else {
      const group = named.get(key) ?? [];
      group.push(row);
      named.set(key, group);
    }
  }
  return (reference: string, start: number, get: (id: string) => Promise<ReadResult<SumitBillingPayment>>) => {
    const group = named.get(referenceKey(reference)!);
    const rows = group ? [...group, ...common].sort((a, b) => a.index - b.index) : common;
    return checkoutListing({ ...listing, rows }, reference, start, get);
  };
}

async function checkoutListing(
  listing: Listing, reference: string, start: number, get: (id: string) => Promise<ReadResult<SumitBillingPayment>>
): Promise<CheckoutPayments> {
  const { listedFrom, rows, duplicates } = listing;
  const window = { from: new Date(start), to: listing.window.to };
  let complete = listing.complete;
  const seen = new Set<string>();
  let payments: SumitBillingPayment[] = [];
  const unread: UnreadRow[] = [];
  for (const { data, id, at } of rows) {
    // Only dates proven inside the union but before this window are absent from a separate read.
    if (at !== null && at < start) continue;
    const repeated = id !== null && duplicates.has(id);
    if (repeated) {
      if (seen.has(id)) complete = false;
      seen.add(id);
    }
    if ('raw' in data) unread.push(unreadRow(data.raw, reference));
    else payments.push(data.payment);
  }

  // A listed approval needs its whole payment. Never substitute another checkout's detail read.
  for (const id of attemptsToRead(reference, payments)) {
    const whole = await get(id);
    if (whole.ok) payments = withWholePayment(payments, whole.value);
    else unread.push({ paymentId: id, ours: 'no', amountMinor: null, currency: null });
  }
  return { listedFrom, window, complete, ...(!complete && { truncated: listing.truncated }), unread, ...classifyCheckoutPayments(reference, payments) };
}
