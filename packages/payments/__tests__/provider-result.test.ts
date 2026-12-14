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
// documented visibility bound has passed since the attempt. The lookup describes the listing;
// this decides the create.
describe('lookupPermitsCreate', () => {
  const absent: Lookup<string> = { status: 'proven_absent' };
  const cap = (visibilityBoundSeconds: number | null): OperationCapability => ({ idempotency: 'reference_lookup', visibilityBoundSeconds, movesMoney: true });
  const at = (attemptEnded: number, lookupStarted: number) => ({ attemptEndedAt: new Date(attemptEnded * 1000), lookupStartedAt: new Date(lookupStarted * 1000) });

  it('permits a create only on proven_absent from a lookup that started after the bound passed', () => {
    expect(lookupPermitsCreate(absent, cap(60), at(1000, 1060))).toBe(true);
    expect(lookupPermitsCreate(absent, cap(60), at(1000, 1061))).toBe(true);
  });

  it('a lookup that started before the bound passed proves nothing, even if it ended after', () => {
    expect(lookupPermitsCreate(absent, cap(60), at(1000, 1001))).toBe(false);
    expect(lookupPermitsCreate(absent, cap(60), at(1000, 1059))).toBe(false);
  });

  it('never without a documented bound, whatever the time', () => {
    expect(lookupPermitsCreate(absent, cap(null), at(0, 10 ** 9))).toBe(false);
  });

  it('never on found or unknown', () => {
    for (const c of [cap(0), cap(null)]) {
      expect(lookupPermitsCreate({ status: 'found', value: 'a' }, c, at(0, 100))).toBe(false);
      expect(lookupPermitsCreate({ status: 'unknown', reason: 'r', candidates: [] }, c, at(0, 100))).toBe(false);
    }
  });

  it('refuses a malformed bound or time instead of guessing', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(lookupPermitsCreate(absent, cap(bad), at(0, 10 ** 9))).toBe(false);
    expect(lookupPermitsCreate(absent, cap(60), { attemptEndedAt: new Date(Number.NaN), lookupStartedAt: new Date(10 ** 12) })).toBe(false);
    expect(lookupPermitsCreate(absent, cap(60), { attemptEndedAt: new Date(10 ** 12), lookupStartedAt: new Date(Number.NaN) })).toBe(false);
  });

  it('is exported from the /types entry as well', () => {
    expect(typesEntry.lookupPermitsCreate).toBe(lookupPermitsCreate);
  });
});
