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

// Rule N2: without a documented visibility bound, an empty listing does not prove that an
// uncertain create was not applied. The lookup describes the listing; this decides the create.
describe('lookupPermitsCreate', () => {
  const absent: Lookup<string> = { status: 'proven_absent' };
  const lookupBased = (visibilityBoundDocumented: boolean): OperationCapability => ({ idempotency: 'reference_lookup', visibilityBoundDocumented, movesMoney: true });

  it('permits a create only on proven_absent from a provider that bounds visibility', () => {
    expect(lookupPermitsCreate(absent, lookupBased(true))).toBe(true);
    expect(lookupPermitsCreate(absent, lookupBased(false))).toBe(false);
  });

  it('never on found or unknown', () => {
    for (const cap of [lookupBased(true), lookupBased(false)]) {
      expect(lookupPermitsCreate({ status: 'found', value: 'a' }, cap)).toBe(false);
      expect(lookupPermitsCreate({ status: 'unknown', reason: 'r', candidates: [] }, cap)).toBe(false);
    }
  });

  it('a provider idempotency key does not need the lookup, but an absent bound still blocks it', () => {
    expect(lookupPermitsCreate(absent, { idempotency: 'provider_key', visibilityBoundDocumented: false, movesMoney: true })).toBe(false);
  });

  it('is exported from the /types entry as well', () => {
    expect(typesEntry.lookupPermitsCreate).toBe(lookupPermitsCreate);
  });
});
