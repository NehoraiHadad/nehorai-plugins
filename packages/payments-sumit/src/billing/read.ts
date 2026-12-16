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
import { SUMIT_MAX_AMOUNT_MINOR, type SumitCurrency, type SumitMoney } from './types.js';

export type Read<T> = { state: 'absent' } | { state: 'value'; value: T } | { state: 'unreadable' };
export const ABSENT = Object.freeze({ state: 'absent' } as const);
export const UNREADABLE = Object.freeze({ state: 'unreadable' } as const);
const value = <T>(v: T): Read<T> => ({ state: 'value', value: v });

const isNone = (v: JsonTree | undefined): v is null | undefined => v === undefined || v === null;
export const isAbsent = (r: Read<unknown>): boolean => r.state === 'absent';
export const is = <T>(r: Read<T>, v: T): boolean => r.state === 'value' && r.value === v;
export const valueOrNull = <T>(r: Read<T>): T | null => (r.state === 'value' ? r.value : null);

const INT64_MAX = 9_223_372_036_854_775_807n;

/** Whether a value is an id as this adapter holds it: the digits of a positive int64. */
export const isId = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= INT64_MAX;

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

export function readBool(v: JsonTree | undefined): Read<boolean> {
  if (isNone(v)) return ABSENT;
  return typeof v === 'boolean' ? value(v) : UNREADABLE;
}

/** A string; the empty string reads as absent. */
export function readString(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || v === '') return ABSENT;
  return typeof v === 'string' ? value(v) : UNREADABLE;
}

/** A field the swagger types as a nullable string that must say nothing: absent, null or ''. */
export const saysNoString = (v: JsonTree | undefined): boolean => isNone(v) || v === '';
/** A field the swagger types as a nullable number that must say nothing: absent or null. */
export const saysNoNumber = (v: JsonTree | undefined): boolean => isNone(v);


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

/**
 * An amount in hundredths of the currency's major unit (SUMIT's `Amount` is a decimal of major
 * units): absent when 0 or missing, a value when it is a whole number of hundredths. Not capped by
 * what this adapter sells (SUMIT_MAX_AMOUNT_MINOR caps what it sends), only by exactness: past
 * 2^53 hundredths a number is not exact.
 */
export function readAmount(v: JsonTree | undefined, zero: 'absent' | 'value' = 'absent'): Read<number> {
  if (isNone(v)) return ABSENT;
  if (!(v instanceof JsonNumber)) return UNREADABLE;
  const h = hundredths(v.literal);
  if (h === null || h < 0n) return UNREADABLE;
  if (h === 0n) return zero === 'value' ? value(0) : ABSENT;
  return h <= BigInt(Number.MAX_SAFE_INTEGER) ? value(Number(h)) : UNREADABLE;
}

/**
 * A date-time as SUMIT writes it (`2026-12-14T23:28:24+02:00`, fractions of a second allowed).
 * Kept as written: the time zone SUMIT means without an offset is unverified.
 */
export function readDate(v: JsonTree | undefined): Read<string> {
  if (isNone(v) || v === '') return ABSENT;
  if (typeof v !== 'string') return UNREADABLE;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))?$/.exec(v);
  if (!m) return UNREADABLE;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  // An offset is at most 14:00 (UTC+14), in whole minutes.
  const offsetOk = m[7] === undefined || (Number(m[7]) * 60 + Number(m[8]) <= 14 * 60 && Number(m[8]) < 60);
  const day = new Date(Date.UTC(y!, mo! - 1, d!));
  const valid = offsetOk && day.getUTCMonth() === mo! - 1 && day.getUTCDate() === d! && h! < 24 && mi! < 60 && s! < 60;
  return valid ? value(v) : UNREADABLE;
}

/**
 * The instant a date-time names, for comparing with a window: milliseconds since the epoch,
 * whether digits past the millisecond add time (`.0009` is after `.000`), and whether the text
 * names no offset (its zone is then unknown, within 14 hours of UTC). Null when unreadable.
 */
export function instantOf(date: string): { ms: number; pastMs: boolean; zoneless: boolean } | null {
  if (readDate(date).state !== 'value') return null;
  const zoneless = !/(?:Z|[+-]\d{2}:\d{2})$/.test(date);
  const ms = Date.parse(zoneless ? `${date}Z` : date);
  if (!Number.isFinite(ms)) return null;
  const fraction = /\.(\d+)/.exec(date)?.[1] ?? '';
  return { ms, pastMs: /[1-9]/.test(fraction.slice(3)), zoneless };
}

/**
 * Whether a date lies within [from, to] (ms, inclusive, to the digit). A date that names no offset
 * names no instant, so it is never shown within (SUMIT writes its offset: `+02:00`, recorded).
 */
export function datedWithin(date: string | null, from: number, to: number): boolean {
  if (date === null) return false;
  const t = instantOf(date);
  if (t === null || t.zoneless) return false;
  return t.ms >= from && (t.ms < to || (t.ms === to && !t.pastMs));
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

/**
 * swagger `Accounting_Typed_DocumentCurrency` (integer), every value it lists (2026-12-14), as ISO
 * codes. Payments are read in any of them; checkouts are sold only in {@link CURRENCY_CODE}.
 */
export const DOCUMENT_CURRENCY: ReadonlyMap<number, string> = new Map<number, string>([
  [0, 'ILS'], [1, 'USD'], [2, 'EUR'], [3, 'CAD'], [4, 'CHF'], [5, 'GBP'], [6, 'AUD'], [8, 'JPY'],
  [9, 'SEK'], [10, 'NOK'], [11, 'DKK'], [12, 'ZAR'], [13, 'JOD'], [14, 'LBP'], [15, 'EGP'],
  [32, 'ARS'], [44, 'BSD'], [48, 'BHD'], [50, 'BDT'], [51, 'AMD'], [52, 'BBD'], [60, 'BMD'],
  [64, 'BTN'], [68, 'BOB'], [72, 'BWP'], [84, 'BZD'], [90, 'SBD'], [96, 'BND'], [104, 'MMK'],
  [108, 'BIF'], [116, 'KHR'], [132, 'CVE'], [136, 'KYD'], [144, 'LKR'], [152, 'CLP'], [156, 'CNY'],
  [170, 'COP'], [174, 'KMF'], [188, 'CRC'], [191, 'HRK'], [192, 'CUP'], [203, 'CZK'], [214, 'DOP'],
  [222, 'SVC'], [230, 'ETB'], [232, 'ERN'], [238, 'FKP'], [242, 'FJD'], [262, 'DJF'], [270, 'GMD'],
  [292, 'GIP'], [320, 'GTQ'], [324, 'GNF'], [328, 'GYD'], [332, 'HTG'], [340, 'HNL'], [344, 'HKD'],
  [348, 'HUF'], [352, 'ISK'], [356, 'INR'], [360, 'IDR'], [364, 'IRR'], [368, 'IQD'], [388, 'JMD'],
  [398, 'KZT'], [404, 'KES'], [408, 'KPW'], [410, 'KRW'], [414, 'KWD'], [417, 'KGS'], [418, 'LAK'],
  [426, 'LSL'], [430, 'LRD'], [434, 'LYD'], [446, 'MOP'], [454, 'MWK'], [458, 'MYR'], [462, 'MVR'],
  [480, 'MUR'], [484, 'MXN'], [496, 'MNT'], [498, 'MDL'], [504, 'MAD'], [512, 'OMR'], [516, 'NAD'],
  [524, 'NPR'], [532, 'ANG'], [533, 'AWG'], [548, 'VUV'], [554, 'NZD'], [558, 'NIO'], [566, 'NGN'],
  [586, 'PKR'], [590, 'PAB'], [598, 'PGK'], [600, 'PYG'], [604, 'PEN'], [608, 'PHP'], [634, 'QAR'],
  [643, 'RUB'], [646, 'RWF'], [654, 'SHP'], [682, 'SAR'], [690, 'SCR'], [694, 'SLL'], [702, 'SGD'],
  [704, 'VND'], [706, 'SOS'], [748, 'SZL'], [760, 'SYP'], [764, 'THB'], [776, 'TOP'], [780, 'TTD'],
  [784, 'AED'], [788, 'TND'], [800, 'UGX'], [807, 'MKD'], [834, 'TZS'], [858, 'UYU'], [860, 'UZS'],
  [882, 'WST'], [886, 'YER'], [901, 'TWD'], [931, 'CUC'], [932, 'ZWL'], [933, 'BYN'], [934, 'TMT'],
  [936, 'GHS'], [938, 'SDG'], [941, 'RSD'], [943, 'MZN'], [944, 'AZN'], [946, 'RON'], [949, 'TRY'],
  [950, 'XAF'], [951, 'XCD'], [952, 'XOF'], [953, 'XPF'], [959, 'XAU'], [960, 'XDR'], [961, 'XAG'],
  [967, 'ZMW'], [968, 'SRD'], [969, 'MGA'], [971, 'AFN'], [972, 'TJS'], [973, 'AOA'], [975, 'BGN'],
  [976, 'CDF'], [977, 'BAM'], [980, 'UAH'], [981, 'GEL'], [985, 'PLN'], [986, 'BRL'], [990, 'CLF'],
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

/** An amount this adapter can ask for, as a plain copy, or why it is not one. */
export function snapshotMoney(m: unknown): SumitMoney | string {
  if (!m || typeof m !== 'object') return 'amount is required';
  const { amountMinor, currency } = m as SumitMoney;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > SUMIT_MAX_AMOUNT_MINOR) {
    return `amount.amountMinor must be an integer from 1 to ${SUMIT_MAX_AMOUNT_MINOR}`;
  }
  if (!CURRENCY_CODE.has(currency)) return `currency must be one of ${[...CURRENCY_CODE.keys()].join(', ')}`;
  return { amountMinor, currency };
}
