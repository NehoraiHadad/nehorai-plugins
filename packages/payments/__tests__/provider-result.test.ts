import { describe, it, expect } from 'vitest';
import {
  providerOk,
  providerError,
  recurringMayBill,
  lookupPermitsCreate,
  PROVIDER_ERROR_RETRYABLE,
  type Lookup,
  type OperationCapability,
  type RecurringStatus,
} from '../src/index.js';
import * as typesEntry from '../src/types/index.js';

describe('ProviderResult', () => {
  it('providerOk wraps a value', () => {
    expect(providerOk(5)).toEqual({ ok: true, value: 5 });
  });

  it('providerError fills retryable from the kind and keeps logging fields', () => {
    expect(providerError('unknown_outcome', 'timeout after send', { httpStatus: 504 })).toEqual({
      ok: false,
      error: { kind: 'unknown_outcome', retryable: false, message: 'timeout after send', httpStatus: 504 },
    });
    expect(providerError('not_sent', 'ECONNREFUSED').error.retryable).toBe(true);
    expect(providerError('unavailable', 'HTML body').error.retryable).toBe(true);
  });

  it('an uncertain mutation is never retryable: it must be resolved by lookup first', () => {
    expect(PROVIDER_ERROR_RETRYABLE.unknown_outcome).toBe(false);
  });


  it('is exported from the /types entry as well', () => {
    expect(typesEntry.providerOk).toBe(providerOk);
  });
});

describe('RecurringStatus', () => {
  it.each<[RecurringStatus, boolean]>([
    ['active', true],
    ['pending_first_payment', true],
    ['in_dunning', true],
    ['blocked', true],
    ['unknown', true],
    ['canceled', false],
    ['ended', false],
  ])('%s may bill: %s', (status, mayBill) => {
    expect(recurringMayBill(status)).toBe(mayBill);
  });
});

describe('evidence on an error', () => {
  it('keeps the provider ids the response named, so a lost outcome can be reconciled', () => {
    const r = providerError('unknown_outcome', 'standing order missing', { evidence: { paymentId: '9', customerId: '8' } });
    expect(r.error.evidence).toEqual({ paymentId: '9', customerId: '8' });
    expect(providerError('rejected', 'declined').error).not.toHaveProperty('evidence');
  });
});

// Rule N2: an empty listing proves an uncertain create was not applied only once the provider's
// documented visibility bound had passed when the listing was read. The time comes from the
// lookup itself (listedFrom), so it cannot belong to another lookup.
describe('lookupPermitsCreate', () => {
  const cap = (visibilityBoundSeconds: number | null): OperationCapability => ({ idempotency: 'reference_lookup', visibilityBoundSeconds, movesMoney: true });
  const absentAt = (ms: number): Lookup<string> => ({ status: 'proven_absent', listedFrom: new Date(ms) });
  const ended = new Date(1_000_000);
  const now = new Date(10_000_000);

  it('permits a create only when the listing was read at least the bound after the attempt', () => {
    expect(lookupPermitsCreate(absentAt(1_060_000), cap(60), ended, now)).toBe(true);
    expect(lookupPermitsCreate(absentAt(1_060_001), cap(60), ended, now)).toBe(true);
    expect(lookupPermitsCreate(absentAt(1_059_999), cap(60), ended, now)).toBe(false);
    expect(lookupPermitsCreate(absentAt(1_000_001), cap(60), ended, now)).toBe(false);
  });

  it('a listing read before the attempt ended proves nothing, however far apart', () => {
    expect(lookupPermitsCreate(absentAt(0), cap(60), ended, now)).toBe(false);
  });

  it('a listing time in the future proves nothing', () => {
    expect(lookupPermitsCreate(absentAt(now.getTime() + 1), cap(60), ended, now)).toBe(false);
  });

  it('never without a documented bound, whatever the time', () => {
    expect(lookupPermitsCreate(absentAt(9_000_000), cap(null), ended, now)).toBe(false);
  });

  it('never on found or unknown, nor on a proven_absent that also names something', () => {
    for (const c of [cap(0), cap(null)]) {
      expect(lookupPermitsCreate({ status: 'found', value: 'a' }, c, ended, now)).toBe(false);
      expect(lookupPermitsCreate({ status: 'unknown', reason: 'r', candidates: [] }, c, ended, now)).toBe(false);
    }
    const mixed = [
      { status: 'proven_absent', listedFrom: new Date(9_000_000), candidates: ['x'] },
      { status: 'proven_absent', listedFrom: new Date(9_000_000), value: 'x' },
      { status: 'proven_absent' },
    ] as unknown as Lookup<string>[];
    for (const l of mixed) expect(lookupPermitsCreate(l, cap(0), ended, now), JSON.stringify(l)).toBe(false);
  });

  it('refuses a malformed bound or time instead of guessing', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(lookupPermitsCreate(absentAt(9_000_000), cap(bad), ended, now)).toBe(false);
    expect(lookupPermitsCreate(absentAt(Number.NaN), cap(60), ended, now)).toBe(false);
    expect(lookupPermitsCreate(absentAt(9_000_000), cap(60), new Date(Number.NaN), now)).toBe(false);
    const fake = { getTime: () => null } as unknown as Date;
    expect(lookupPermitsCreate({ status: 'proven_absent', listedFrom: fake }, cap(0), new Date(0), now)).toBe(false);
    expect(lookupPermitsCreate(absentAt(9_000_000), cap(0), fake, now)).toBe(false);
  });

  it('a bound of zero permits a create from a listing read after the attempt ended', () => {
    expect(lookupPermitsCreate(absentAt(1_000_000), cap(0), ended, now)).toBe(true);
    expect(lookupPermitsCreate(absentAt(999_999), cap(0), ended, now)).toBe(false);
  });

  it('refuses a proven_absent with inherited or hidden fields, or a listedFrom that is a getter', () => {
    const withProto = Object.assign(Object.create({ candidates: ['x'] }), { status: 'proven_absent', listedFrom: new Date(9_000_000) });
    const hidden = Object.defineProperty({ status: 'proven_absent', listedFrom: new Date(9_000_000) }, 'value', { value: 'x', enumerable: false });
    const sym = { status: 'proven_absent', listedFrom: new Date(9_000_000), [Symbol('x')]: 1 };
    let reads = 0;
    const getter = Object.defineProperty({ status: 'proven_absent' }, 'listedFrom', { enumerable: true, get: () => new Date(reads++ === 0 ? 9_000_000 : 0) });
    for (const l of [withProto, hidden, sym, getter] as unknown as Lookup<string>[]) expect(lookupPermitsCreate(l, cap(0), ended, now)).toBe(false);
  });

  it('reads a Date by its own time, not by a getTime the object overrides, and only real Dates', () => {
    const lying = new Date(0);
    lying.getTime = () => 9_000_000;
    expect(lookupPermitsCreate({ status: 'proven_absent', listedFrom: lying }, cap(0), ended, now)).toBe(false);
    const forged = Object.setPrototypeOf({}, Date.prototype) as Date;
    expect(lookupPermitsCreate({ status: 'proven_absent', listedFrom: forged }, cap(0), ended, now)).toBe(false);
    const lyingNow = new Date(10_000_000);
    lyingNow.getTime = () => 0;
    expect(lookupPermitsCreate(absentAt(9_000_000), cap(60), ended, lyingNow)).toBe(true);
  });

  it('is exported from the /types entry as well', () => {
    expect(typesEntry.lookupPermitsCreate).toBe(lookupPermitsCreate);
  });
});
