/**
 * Reading SUMIT response fields from the strict tree (json.ts). Each field reads as one of three
 * states: absent (missing or null), a value, or unreadable (sent, but not in the form the swagger
 * documents for it). An unreadable field is a fact that may matter, so a caller never treats it
 * as absent.
 *
 * Forms follow the swagger published on 2026-12-14: ids are int64 numbers, enums are integers,
 * amounts are decimal numbers, dates are date-time strings. Numbers are read from their literal
 * text, so nothing is ever rounded.
 */
import { JsonNumber, JsonObject, type JsonTree } from './json.js';
import { SUMIT_MAX_AMOUNT_MINOR, type SumitCurrency } from './types.js';

export type Read<T> = { state: 'absent' } | { state: 'value'; value: T } | { state: 'unreadable' };
export const ABSENT = Object.freeze({ state: 'absent' } as const);
export const UNREADABLE = Object.freeze({ state: 'unreadable' } as const);
const value = <T>(v: T): Read<T> => ({ state: 'value', value: v });

const isNone = (v: JsonTree | undefined): v is null | undefined => v === undefined || v === null;
export const isAbsent = (r: Read<unknown>): boolean => r.state === 'absent';
export const is = <T>(r: Read<T>, v: T): boolean => r.state === 'value' && r.value === v;
export const valueOrNull = <T>(r: Read<T>): T | null => (r.state === 'value' ? r.value : null);

const INT64_MAX = 9_223_372_036_854_775_807n;

/** A positive int64 literal as its digits, or null. */
export function idText(v: JsonTree | undefined): string | null {
  if (!(v instanceof JsonNumber) || !/^[1-9]\d{0,18}$/.test(v.literal)) return null;
  return BigInt(v.literal) <= INT64_MAX ? v.literal : null;
}

/** An id: a positive int64. 0 names nothing (swagger: "zero when no linked document"). */
export function readId(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || (v instanceof JsonNumber && v.literal === '0')) return ABSENT;
  const id = idText(v);
  return id === null ? UNREADABLE : value(id);
}

/** A list of ids. */
export function readIdList(v: JsonTree | undefined): Read<string[]> {
  if (isNone(v)) return ABSENT;
  if (!Array.isArray(v)) return UNREADABLE;
  const ids = v.map(idText);
  return ids.every((x): x is string => x !== null) ? value(ids) : UNREADABLE;
}

/** The readable ids of a list, even when others in it are not: for evidence only. */
export function readableIds(v: JsonTree | undefined): string[] {
  return Array.isArray(v) ? v.map(idText).filter((x): x is string => x !== null) : [];
}

export function readBool(v: JsonTree | undefined): Read<boolean> {
  if (isNone(v)) return ABSENT;
  return typeof v === 'boolean' ? value(v) : UNREADABLE;
}

/** A string; the empty string reads as absent. */
export function readString(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || v === '') return ABSENT;
  return typeof v === 'string' ? value(v) : UNREADABLE;
}

/** A whole number from `min` to `max`, written as plain digits. */
export function readInt(v: JsonTree | undefined, min: number, max: number): Read<number> {
  if (isNone(v)) return ABSENT;
  if (!(v instanceof JsonNumber) || !/^-?(?:0|[1-9]\d{0,8})$/.test(v.literal)) return UNREADABLE;
  const n = Number(v.literal);
  return n >= min && n <= max ? value(n) : UNREADABLE;
}

/** An integer enum value (the swagger declares SUMIT's enums as integers), mapped. */
export function readEnum<T>(v: JsonTree | undefined, map: ReadonlyMap<number, T>): Read<T> {
  if (isNone(v)) return ABSENT;
  if (!(v instanceof JsonNumber) || !/^(?:0|[1-9]\d{0,8})$/.test(v.literal)) return UNREADABLE;
  const mapped = map.get(Number(v.literal));
  return mapped === undefined ? UNREADABLE : value(mapped);
}

/**
 * The decimal a number literal denotes, scaled to hundredths, when it is a whole number of them.
 * Read from the text, so `1.005` is not 1.00 or 1.01: it is unreadable as an amount.
 */
export function hundredths(literal: string): bigint | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!m) return null;
  const [, sign, int, frac = '', exp = '0'] = m;
  if (exp.replace(/^[+-]/, '').length > 6) return null;
  const digits = (int + frac).replace(/^0+(?=\d)/, '');
  const scale = Number(exp) - frac.length + 2; // power of ten that turns the digits into hundredths
  let n: bigint;
  if (scale >= 0) {
    if (scale > 30) return /^0+$/.test(digits) ? 0n : null;
    n = BigInt(digits) * 10n ** BigInt(scale);
  } else {
    const cut = digits.length + scale;
    const kept = cut > 0 ? digits.slice(0, cut) : '0';
    const dropped = cut > 0 ? digits.slice(cut) : digits;
    if (/[1-9]/.test(dropped)) return null;
    n = BigInt(kept);
  }
  return sign === '-' ? -n : n;
}

/** An amount in minor units (hundredths): absent when 0 or missing, a value when exact and in range. */
export function readAmount(v: JsonTree | undefined): Read<number> {
  if (isNone(v)) return ABSENT;
  if (!(v instanceof JsonNumber)) return UNREADABLE;
  const h = hundredths(v.literal);
  if (h === null || h < 0n) return UNREADABLE;
  if (h === 0n) return ABSENT;
  return h <= BigInt(SUMIT_MAX_AMOUNT_MINOR) ? value(Number(h)) : UNREADABLE;
}

/**
 * A date-time as SUMIT writes it (`2026-12-14T23:28:24+02:00`, fractions of a second allowed).
 * Kept as written: the time zone SUMIT means without an offset is unverified.
 */
export function readDate(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || v === '') return ABSENT;
  if (typeof v !== 'string') return UNREADABLE;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/.exec(v);
  if (!m) return UNREADABLE;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const day = new Date(Date.UTC(y!, mo! - 1, d!));
  const valid = day.getUTCMonth() === mo! - 1 && day.getUTCDate() === d! && h! < 24 && mi! < 60 && s! < 60;
  return valid ? value(v) : UNREADABLE;
}

/** The last four digits of a card. */
export function readLastDigits(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || v === '') return ABSENT;
  return typeof v === 'string' && /^\d{4}$/.test(v) ? value(v) : UNREADABLE;
}

/** An object field: absent, an object, or unreadable. */
export function readObject(v: JsonTree | undefined): Read<JsonObject> {
  if (isNone(v)) return ABSENT;
  return v instanceof JsonObject ? value(v) : UNREADABLE;
}

/** swagger `Accounting_Typed_DocumentCurrency` (integer): the three currencies this adapter sells in. */
export const DOCUMENT_CURRENCY: ReadonlyMap<number, SumitCurrency> = new Map([
  [0, 'ILS'],
  [1, 'USD'],
  [2, 'EUR'],
]);
export const CURRENCY_CODE: ReadonlyMap<SumitCurrency, number> = new Map([
  ['ILS', 0],
  ['USD', 1],
  ['EUR', 2],
]);

/** swagger `Typed.PaymentMethodType` (integer): Other 0, CreditCard 1, DirectDebit 2. */
export const PAYMENT_METHOD_TYPE: ReadonlyMap<number, 'other' | 'credit_card' | 'direct_debit'> = new Map([
  [0, 'other'],
  [1, 'credit_card'],
  [2, 'direct_debit'],
]);
