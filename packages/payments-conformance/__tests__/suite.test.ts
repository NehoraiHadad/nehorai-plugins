import { describe, it, expect } from 'vitest';
import { providerError, providerOk, type ProviderResult, type RecurringStatus } from '@nehorai/payments';
import { reply, runConformance, type ConformanceTarget, type TestApi } from '../src/index.js';

/** Runs the suite against a target with a collecting runner; returns the names of failed checks. */
async function failuresOf(target: ConformanceTarget): Promise<string[]> {
  const tests: { name: string; fn: () => Promise<void> | void }[] = [];
  const path: string[] = [];
  const api: TestApi = {
    describe: (name, fn) => {
      path.push(name);
      fn();
      path.pop();
    },
    it: (name, fn) => {
      tests.push({ name: [...path, name].join(' > '), fn });
    },
    expect: expect as unknown as TestApi['expect'],
  };
  runConformance(target, api);
  const failed: string[] = [];
  for (const t of tests) {
    try {
      await t.fn();
    } catch {
      failed.push(t.name);
    }
  }
  expect(tests.length).toBeGreaterThan(0);
  return failed;
}

/** A toy adapter that classifies like the contract says. */
async function classify(fetch: typeof globalThis.fetch, kind: 'read' | 'mutation'): Promise<ProviderResult<unknown>> {
  let res: Response;
  try {
    res = await fetch('https://provider.test/x', { method: 'POST' });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    if (code === 'ENOTFOUND' || code === 'ECONNREFUSED') return providerError(kind === 'read' ? 'unavailable' : 'not_sent', 'not sent');
    return providerError(kind === 'read' ? 'unavailable' : 'unknown_outcome', 'lost');
  }
  if (res.status === 401 || res.status === 403) return providerError('unauthorized', 'auth');
  if (res.status !== 200) return providerError(kind === 'read' ? 'unavailable' : 'unknown_outcome', 'http');
  try {
    const body = JSON.parse(await res.text());
    if (body && body.ok === true) return providerOk(body);
    if (body && body.ok === false) return providerError('rejected', 'no');
  } catch {
    /* fall through */
  }
  return providerError(kind === 'read' ? 'unavailable' : 'unknown_outcome', 'malformed');
}

const good: ConformanceTarget = {
  name: 'toy',
  providerFaults: [{ name: 'business refusal', reply: reply({ ok: false }), mutation: 'rejected', read: 'rejected' }],
  mutations: { charge: (f) => classify(f, 'mutation') },
  reads: { get: (f) => classify(f, 'read') },
  recurringStatus: {
    map: (v) => (v === 0 ? 'active' : v === 1 ? 'canceled' : 'unknown'),
    documented: [
      [0, 'active'],
      [1, 'canceled'],
    ],
  },
  lookups: {
    find: {
      call: async () => providerOk({ status: 'unknown', reason: 'incomplete', candidates: [] }),
      incomplete: [{ name: 'cap hit', replies: [] }],
    },
  },
};

describe('the conformance suite', () => {
  it('passes a conforming adapter', async () => {
    expect(await failuresOf(good)).toEqual([]);
  });

  it('fails an adapter that reports a lost mutation as unavailable', async () => {
    const bad = { ...good, mutations: { charge: (f: typeof fetch) => classify(f, 'read') } };
    expect((await failuresOf(bad)).some((n) => n.includes('timeout'))).toBe(true);
  });

  it('fails an adapter that retries a mutation itself', async () => {
    const retrying = {
      ...good,
      mutations: {
        charge: async (f: typeof fetch) => {
          const first = await classify(f, 'mutation');
          return first.ok ? first : classify(f, 'mutation').catch(() => first);
        },
      },
    };
    expect((await failuresOf(retrying)).length).toBeGreaterThan(0);
  });

  it('fails a status map that guesses an undocumented value', async () => {
    const guessing = { ...good, recurringStatus: { ...good.recurringStatus!, map: (v: unknown) => (v === 1 || v === '1' ? 'canceled' : 'active') as RecurringStatus } };
    expect((await failuresOf(guessing)).some((n) => n.includes('undocumented'))).toBe(true);
  });

  it('fails a lookup that proves absence from an incomplete listing', async () => {
    const proving = {
      ...good,
      lookups: { find: { call: async () => providerOk({ status: 'proven_absent' as const }), incomplete: [{ name: 'cap hit', replies: [] }] } },
    };
    expect(await failuresOf(proving)).toEqual(['toy conformance > lookup find > cap hit: never proven_absent']);
  });
});
