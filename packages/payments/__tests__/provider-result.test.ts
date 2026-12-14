import { describe, it, expect } from 'vitest';
import {
  providerOk,
  providerError,
  recurringMayBill,
  PROVIDER_ERROR_RETRYABLE,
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
