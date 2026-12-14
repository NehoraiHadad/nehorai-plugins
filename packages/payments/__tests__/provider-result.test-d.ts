import { describe, it, expectTypeOf } from 'vitest';
import type { MutationResult, ReadResult } from '../src/index.js';

type ReadKind = Extract<ReadResult<number>, { ok: false }>['error']['kind'];
type MutationKind = Extract<MutationResult<number>, { ok: false }>['error']['kind'];

describe('result kinds by operation type', () => {
  it('a read can never be not_sent or unknown_outcome', () => {
    expectTypeOf<'unknown_outcome' extends ReadKind ? true : false>().toEqualTypeOf<false>();
    expectTypeOf<'not_sent' extends ReadKind ? true : false>().toEqualTypeOf<false>();
  });
  it('a mutation can never be merely unavailable', () => {
    expectTypeOf<'unavailable' extends MutationKind ? true : false>().toEqualTypeOf<false>();
    expectTypeOf<'unknown_outcome' extends MutationKind ? true : false>().toEqualTypeOf<true>();
  });
});
