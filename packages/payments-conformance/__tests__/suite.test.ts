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
/** An own data property's value: never a getter's, never an inherited one. */
const own = (o: object, k: PropertyKey): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && 'value' in d ? d.value : undefined;
};

/** Made by an Error constructor (has the error slot), not merely inheriting from one. */
const isRealError = (e: unknown): e is object =>
  !!e && typeof e === 'object' && !(Symbol.toStringTag in e) && Object.prototype.toString.call(e) === '[object Error]';

/** One socket error naming a DNS lookup or connect that failed, and nothing behind it. */
function attemptNotSent(c: unknown): boolean {
  if (!isRealError(c) || Object.getOwnPropertyDescriptor(c, 'errors') || own(c, 'cause') !== undefined) return false;
  const code = own(c, 'code');
  const syscall = own(c, 'syscall');
  return (
    (syscall === 'getaddrinfo' && (code === 'ENOTFOUND' || code === 'EAI_AGAIN')) ||
    (syscall === 'connect' && (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH'))
  );
}

/** Not sent: one such socket error, or a real AggregateError of them at every index. */
function notSent(c: unknown): boolean {
  if (attemptNotSent(c)) return true;
  if (!isRealError(c) || Object.getPrototypeOf(c) !== AggregateError.prototype || own(c, 'syscall') !== undefined) return false;
  const errors = own(c, 'errors');
  if (!Array.isArray(errors) || errors.length === 0) return false;
  for (let k = 0; k < errors.length; k++) if (!Object.hasOwn(errors, k) || !attemptNotSent(errors[k])) return false;
  return true;
}

async function classify(fetch: typeof globalThis.fetch, kind: 'read' | 'mutation'): Promise<ProviderResult<unknown>> {
  let res: Response;
  try {
    res = await fetch('https://provider.test/x', { method: 'POST' });
  } catch (e) {
    // Only fetch's own TypeError wraps a socket error silently.
    if (isRealError(e) && Object.getPrototypeOf(e) === TypeError.prototype && own(e, 'message') === 'fetch failed' && notSent(own(e, 'cause'))) return providerError(kind === 'read' ? 'unavailable' : 'not_sent', 'not sent');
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
        return providerOk(page.items.length === 1 ? { status: 'found', value: page.items[0] } : { status: 'proven_absent', listedFrom: new Date() });
      },
      idOf: (v) => String(v),
      scenarios: [
        { name: 'cap hit', replies: [reply({ items: ['b'], complete: false })], expect: { status: 'unknown', candidateIds: ['b'], calls: 1 }, incomplete: true },
        { name: 'ours', replies: [reply({ items: ['a'], complete: true })], expect: { status: 'found', id: 'a', calls: 1 } },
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
      lookups: { find: { ...good.lookups!.find, call: async (f: typeof fetch) => (await f('x'), providerOk({ status: 'proven_absent' as const, listedFrom: new Date() })) } },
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
    // Makes one request too many but still returns the right answer: only the count shows it.
    const paging = {
      ...good,
      lookups: {
        find: {
          ...good.lookups!.find,
          call: async (f: typeof fetch) => {
            const r = await good.lookups!.find.call(f);
            await f('x').catch(() => undefined);
            return r;
          },
        },
      },
    };
    expect(await failuresOf(paging)).toEqual([
      'toy conformance > lookup find > cap hit → unknown in 1 request(s)',
      'toy conformance > lookup find > ours → found in 1 request(s)',
      'toy conformance > lookup find > none → proven_absent in 1 request(s)',
    ]);
  });

  it('fails a lookup that finds the wrong object or drops a candidate', async () => {
    const wrong = {
      ...good,
      lookups: {
        find: {
          ...good.lookups!.find,
          call: async (f: typeof fetch) => {
            const r = await good.lookups!.find.call(f);
            if (!r.ok) return r;
            if (r.value.status === 'found') return providerOk({ status: 'found' as const, value: 'z' });
            if (r.value.status === 'unknown') return providerOk({ ...r.value, candidates: [] });
            return r;
          },
        },
      },
    };
    expect(await failuresOf(wrong)).toEqual([
      'toy conformance > lookup find > cap hit → unknown in 1 request(s)',
      'toy conformance > lookup find > ours → found in 1 request(s)',
    ]);
  });

  it('fails a target without an incomplete lookup scenario', async () => {
    const noIncomplete = { ...good, lookups: { find: { ...good.lookups!.find, scenarios: good.lookups!.find.scenarios.filter((s) => !s.incomplete) } } };
    expect(await failuresOf(noIncomplete)).toEqual(['toy conformance > lookup find > has a scenario where the listing is incomplete']);
  });
});
