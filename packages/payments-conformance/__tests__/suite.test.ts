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
      call: async (f) => {
        const r = await f('https://toy.test/list');
        const page = (await r.json()) as { items: string[]; complete: boolean };
        if (!page.complete) return providerOk({ status: 'unknown', reason: 'incomplete', candidates: page.items });
        return providerOk(page.items.length === 1 ? { status: 'found', value: page.items[0] } : { status: 'proven_absent' });
      },
      scenarios: [
        { name: 'cap hit', replies: [reply({ items: [], complete: false })], expect: { status: 'unknown', candidates: 0, calls: 1 }, incomplete: true },
        { name: 'ours', replies: [reply({ items: ['a'], complete: true })], expect: { status: 'found', calls: 1 } },
        { name: 'none', replies: [reply({ items: [], complete: true })], expect: { status: 'proven_absent', calls: 1 } },
      ],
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
        // Retries, then reports the first result: only the request count shows the retry.
        charge: async (f: typeof fetch) => {
          const first = await classify(f, 'mutation');
          if (!first.ok) await classify(f, 'mutation').catch(() => undefined);
          return first;
        },
      },
    };
    const failures = await failuresOf(retrying);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((n) => n.includes('mutation charge'))).toBe(true);
  });

  it('fails a status map that guesses an undocumented value', async () => {
    const guessing = { ...good, recurringStatus: { ...good.recurringStatus!, map: (v: unknown) => (v === 1 || v === '1' ? 'canceled' : 'active') as RecurringStatus } };
    expect((await failuresOf(guessing)).some((n) => n.includes('undocumented'))).toBe(true);
  });

  it('fails a lookup that proves absence from an incomplete listing', async () => {
    const proving = {
      ...good,
      lookups: { find: { ...good.lookups!.find, call: async (f: typeof fetch) => (await f('x'), providerOk({ status: 'proven_absent' as const })) } },
    };
    expect(await failuresOf(proving)).toContain('toy conformance > lookup find > cap hit → unknown in 1 request(s)');
  });

  it('fails a lookup that always answers found', async () => {
    const finding = {
      ...good,
      lookups: { find: { ...good.lookups!.find, call: async (f: typeof fetch) => (await f('x'), providerOk({ status: 'found' as const, value: 'a' })) } },
    };
    const failures = await failuresOf(finding);
    expect(failures).toContain('toy conformance > lookup find > none → proven_absent in 1 request(s)');
    expect(failures).toContain('toy conformance > lookup find > cap hit → unknown in 1 request(s)');
  });

  it('fails a lookup that pages more than it should', async () => {
    const paging = {
      ...good,
      lookups: { find: { ...good.lookups!.find, call: async (f: typeof fetch) => { await f('x'); return good.lookups!.find.call(f); } } },
    };
    expect((await failuresOf(paging)).length).toBeGreaterThan(0);
  });

  it('fails a target without an incomplete lookup scenario', async () => {
    const noIncomplete = { ...good, lookups: { find: { ...good.lookups!.find, scenarios: good.lookups!.find.scenarios.filter((s) => !s.incomplete) } } };
    expect(await failuresOf(noIncomplete)).toEqual(['toy conformance > lookup find > has a scenario where the listing is incomplete']);
  });
});
