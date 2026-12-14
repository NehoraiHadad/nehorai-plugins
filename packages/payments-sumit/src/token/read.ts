/**
 * Reading SUMIT response fields. Each field is read as one of three states: absent (missing or
 * null), a value, or unreadable (sent, but not something we can hold exactly). An unreadable field
 * is a fact that may matter, so callers never treat it as absent.
 *
 * Ids are int64 and positive: 0 names no object, so it reads as absent. The swagger types these
 * response fields as nullable; whether SUMIT sends null, 0 or nothing for "none" is UNVERIFIED,
 * and all three read the same.
 */
import { SUMIT_MAX_AMOUNT_MINOR, type SumitTokenCurrency } from './types.js';

export type Read<T> = { state: 'absent' } | { state: 'value'; value: T } | { state: 'unreadable' };
export const ABSENT = { state: 'absent' } as const;
export const UNREADABLE = { state: 'unreadable' } as const;

export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
export const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
export const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
export const valueOrNull = <T>(r: Read<T>): T | null => (r.state === 'value' ? r.value : null);

/** Minor units to SUMIT's decimal amount (two decimals for these currencies). */
export const toMajor = (amountMinor: number): number => amountMinor / 100;

/** swagger `Accounting_Typed_DocumentCurrency`: ILS 0, USD 1, EUR 2, as the number or the name. */
export const DOCUMENT_CURRENCY = new Map<unknown, SumitTokenCurrency>([
  [0, 'ILS'],
  [1, 'USD'],
  [2, 'EUR'],
  ['ILS', 'ILS'],
  ['USD', 'USD'],
  ['EUR', 'EUR'],
]);

/** swagger `Typed.PaymentMethodType`: Other 0, CreditCard 1, DirectDebit 2, as the number or the name. */
export const PAYMENT_METHOD_TYPE = new Map<unknown, 'other' | 'credit_card' | 'direct_debit'>([
  [0, 'other'],
  [1, 'credit_card'],
  [2, 'direct_debit'],
  ['Other', 'other'],
  ['CreditCard', 'credit_card'],
  ['DirectDebit', 'direct_debit'],
]);

/** A SUMIT id (int64) as a string, only when it is a positive integer we hold exactly. */
export function idOrNull(v: unknown): string | null {
  if (isPositiveSafeInt(v)) return String(v);
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))) return v;
  return null;
}

export function readId(v: unknown): Read<string> {
  if (v === undefined || v === null || v === 0) return ABSENT;
  const id = idOrNull(v);
  return id === null ? UNREADABLE : { state: 'value', value: id };
}

export function readIdList(v: unknown): Read<string[]> {
  if (v === undefined || v === null) return ABSENT;
  if (!Array.isArray(v)) return UNREADABLE;
  const ids = v.map(idOrNull);
  return ids.every((x): x is string => x !== null) ? { state: 'value', value: ids } : UNREADABLE;
}

/** The readable ids of a list, even when others in it are not: for evidence only. */
export function readableIds(v: unknown): string[] {
  return Array.isArray(v) ? v.map(idOrNull).filter((x): x is string => x !== null) : [];
}

export function readEnum<T>(v: unknown, map: ReadonlyMap<unknown, T>): Read<T> {
  if (v === undefined || v === null) return ABSENT;
  const value = map.get(v);
  return value === undefined ? UNREADABLE : { state: 'value', value };
}

export function readBool(v: unknown): Read<boolean> {
  if (v === undefined || v === null) return ABSENT;
  return typeof v === 'boolean' ? { state: 'value', value: v } : UNREADABLE;
}

/** A string field; the empty string reads as absent. */
export function readString(v: unknown): Read<string> {
  if (v === undefined || v === null || v === '') return ABSENT;
  return typeof v === 'string' ? { state: 'value', value: v } : UNREADABLE;
}

export function readInt(v: unknown): Read<number> {
  if (v === undefined || v === null) return ABSENT;
  return typeof v === 'number' && Number.isSafeInteger(v) ? { state: 'value', value: v } : UNREADABLE;
}

/** SUMIT's decimal amount in minor units: absent when 0 or missing, a value only when exact cents. */
export function readAmount(v: unknown): Read<number> {
  if (v === undefined || v === null || v === 0) return ABSENT;
  const amount = numOrNull(v);
  if (amount === null || amount < 0) return UNREADABLE;
  const minor = Math.round(amount * 100);
  return minor > 0 && minor <= SUMIT_MAX_AMOUNT_MINOR && toMajor(minor) === amount ? { state: 'value', value: minor } : UNREADABLE;
}
