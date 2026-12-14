/**
 * The conformance suite every @nehorai/payments adapter runs (design P1, rules M3, M4, N2).
 *
 * It drives an adapter through a fetch that injects faults, and checks the contract of the
 * core's typed results:
 *
 * - a mutation that may have been applied is `unknown_outcome`, never `unavailable`, and is
 *   never retried by the adapter itself (exactly one request per attempt);
 * - a read never fails as `not_sent` or `unknown_outcome`;
 * - `retryable` always equals the core's default for the kind;
 * - status maps are total: every documented provider value maps explicitly, anything else is
 *   `unknown`;
 * - a lookup gives exactly the result each scenario states (status, found id or candidate ids,
 *   request count), and never `proven_absent` from an incomplete listing.
 *
 * It takes the test runner's `describe` / `it` / `expect`, so it has no runner dependency.
 */
import {
  PROVIDER_ERROR_RETRYABLE,
  type Lookup,
  type ProviderErrorKind,
  type ProviderPaymentStatus,
  type ProviderResult,
  type RecurringStatus,
} from '@nehorai/payments';

/** What the fake fetch does for one call: answer with a status and body, or throw. */
export type FakeReply = { status: number; body: string } | { throws: () => unknown };

export const reply = (body: unknown, status = 200): FakeReply => ({
  status,
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

/** A fault and the error kind it must produce for a mutation and for a read. */
export interface Fault {
  name: string;
  reply: FakeReply;
  mutation: ProviderErrorKind;
  read: ProviderErrorKind;
}

/**
 * A fetch failure shaped as Node 22's fetch throws it (checked on 22.19): a TypeError whose
 * `cause` is the socket error, with its code and the system call that failed.
 */
const socketError = (code: string, syscall?: string) => () =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) }) });

/** A host with several addresses: `cause` is an AggregateError of one socket error per attempt. */
const aggregateError = (...attempts: Array<[code: string, syscall: string]>) => () =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(
      new AggregateError(attempts.map(([code, syscall]) => Object.assign(new Error(code), { code, syscall }))),
      { code: attempts[0][0] }
    ),
  });

/**
 * Transport faults whose meaning does not depend on the provider. Faults whose meaning does
 * (a 400, a 429, the provider's own error envelope) come from the adapter's target.
 */
export const TRANSPORT_FAULTS: readonly Fault[] = Object.freeze([
  { name: 'DNS failure', reply: { throws: socketError('ENOTFOUND', 'getaddrinfo') }, mutation: 'not_sent', read: 'unavailable' },
  { name: 'DNS try-again', reply: { throws: socketError('EAI_AGAIN', 'getaddrinfo') }, mutation: 'not_sent', read: 'unavailable' },
  { name: 'connection refused', reply: { throws: socketError('ECONNREFUSED', 'connect') }, mutation: 'not_sent', read: 'unavailable' },
  {
    name: 'connection refused on every address',
    reply: { throws: aggregateError(['ECONNREFUSED', 'connect'], ['ECONNREFUSED', 'connect']) },
    mutation: 'not_sent',
    read: 'unavailable',
  },
  {
    name: 'refused on one address, reset on another',
    reply: { throws: aggregateError(['ECONNREFUSED', 'connect'], ['ECONNRESET', 'read']) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'reset on one address, refused on another',
    reply: { throws: aggregateError(['ECONNRESET', 'read'], ['ECONNREFUSED', 'connect']) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'refused, reset, refused',
    reply: { throws: aggregateError(['ECONNREFUSED', 'connect'], ['ECONNRESET', 'read'], ['ECONNREFUSED', 'connect']) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a not-sent code in the wrong phase, listing refused connects',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('ECONNREFUSED'), {
            code: 'ECONNREFUSED',
            syscall: 'read',
            errors: [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })],
          }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  { name: 'a connect that timed out', reply: { throws: socketError('ETIMEDOUT', 'connect') }, mutation: 'unknown_outcome', read: 'unavailable' },
  {
    // An attempt list with a hole proves nothing about the missing attempt.
    name: 'an attempt list with a hole',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([]), { errors: new Array(1) }) }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a hole among refused connects',
    reply: {
      throws: () => {
        const errors = [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })];
        errors.length = 2;
        return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([]), { errors }) });
      },
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // Only fetch's own TypeError is a silent wrapper; a timeout around a refused connect may
    // have followed a sent request on another attempt.
    name: 'a timeout whose cause is a refused connect',
    reply: {
      throws: () =>
        Object.assign(new DOMException('The operation was aborted due to timeout', 'TimeoutError'), {
          cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // Only fetch's own TypeError, exactly: a subclass is someone else's wrapper.
    name: 'a TypeError subclass whose cause is a refused connect',
    reply: {
      throws: () => {
        class WrappedError extends TypeError {}
        return new WrappedError('fetch failed', { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }) });
      },
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // fetch's own wrapper says "fetch failed"; another message is someone else's error.
    name: 'a TypeError with another message whose cause is a refused connect',
    reply: { throws: () => new TypeError('timed out after sending', { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }) }) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // Inheriting from AggregateError.prototype does not make an object one.
    name: 'an object made from AggregateError.prototype listing refused connects',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(Object.create(AggregateError.prototype), { errors: [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })] }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a thrown object with no string form',
    reply: { throws: () => Object.create(null) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // An `errors` list proves something only on a real AggregateError.
    name: 'a timeout that lists refused connects',
    reply: {
      throws: () =>
        Object.assign(new DOMException('The operation was aborted due to timeout', 'TimeoutError'), {
          errors: [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })],
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a look-alike attempt list that is not an AggregateError',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('several'), { errors: [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })] }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    // Fields are facts only as own data properties: a getter can answer differently each time.
    name: 'a refused connect whose code is a getter',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.defineProperties(new Error('ECONNREFUSED'), {
            code: { get: () => 'ECONNREFUSED', enumerable: true },
            syscall: { value: 'connect', enumerable: true },
          }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a refused connect with a later error behind it',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('ECONNREFUSED', { cause: new Error('ECONNRESET') }), { code: 'ECONNREFUSED', syscall: 'connect' }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a custom error whose cause is a refused connect',
    reply: { throws: () => new Error('wrapped', { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }) }) },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  {
    name: 'a read error that also lists refused connects',
    reply: {
      throws: () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('ECONNRESET'), {
            code: 'ECONNRESET',
            syscall: 'read',
            errors: [Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })],
          }),
        }),
    },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  { name: 'a not-sent code without its system call', reply: { throws: socketError('ECONNREFUSED') }, mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'host unreachable while reading', reply: { throws: socketError('EHOSTUNREACH', 'read') }, mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'connection reset', reply: { throws: socketError('ECONNRESET', 'read') }, mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'socket closed', reply: { throws: socketError('UND_ERR_SOCKET') }, mutation: 'unknown_outcome', read: 'unavailable' },
  {
    name: 'timeout',
    reply: { throws: () => new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
    mutation: 'unknown_outcome',
    read: 'unavailable',
  },
  { name: 'an error without a code', reply: { throws: () => new Error('boom') }, mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 500', reply: reply('Internal Server Error', 500), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 502', reply: reply('Bad Gateway', 502), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 503', reply: reply('Service Unavailable', 503), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 504', reply: reply('Gateway Timeout', 504), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 401', reply: reply('Unauthorized', 401), mutation: 'unauthorized', read: 'unauthorized' },
  { name: 'HTTP 403', reply: reply('Forbidden', 403), mutation: 'unauthorized', read: 'unauthorized' },
  { name: 'a 200 that is not JSON', reply: reply('<html>proxy error</html>'), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'a 200 with truncated JSON', reply: reply('{"Status":0,"Data":{'), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'an empty 200', reply: reply(''), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'a 200 of JSON null', reply: reply('null'), mutation: 'unknown_outcome', read: 'unavailable' },
  // Valid JSON nested deeper than any call stack must be read without throwing.
  { name: 'a 200 of JSON nested 1 000 000 deep', reply: reply('['.repeat(1_000_000) + ']'.repeat(1_000_000)), mutation: 'unknown_outcome', read: 'unavailable' },
]);

/** A fetch that answers call n with replies[n] and counts the calls. */
export function faultFetch(replies: readonly FakeReply[]): { fetch: typeof fetch; calls: () => number } {
  let n = 0;
  const f = async () => {
    const r = replies[n++];
    if (!r) throw new Error(`conformance: unexpected request #${n}`);
    if ('throws' in r) throw r.throws();
    return new Response(r.body, { status: r.status });
  };
  return { fetch: f as unknown as typeof fetch, calls: () => n };
}

type Call<T> = (fetch: typeof globalThis.fetch) => Promise<ProviderResult<T>>;

export interface ConformanceTarget {
  name: string;
  /** Faults whose meaning is the provider's (its error envelope, a 400, a 429, a malformed Success). */
  providerFaults: readonly Fault[];
  /** Each mutation, called with valid input against the given fetch. */
  mutations: Record<string, Call<unknown>>;
  /** Each read, called with valid input against the given fetch. */
  reads: Record<string, Call<unknown>>;
  recurringStatus?: { map: (v: unknown) => RecurringStatus; documented: ReadonlyArray<readonly [unknown, RecurringStatus]> };
  paymentStatus?: { map: (v: unknown) => ProviderPaymentStatus; documented: ReadonlyArray<readonly [unknown, ProviderPaymentStatus]> };
  /**
   * Lookups, each with reply sequences and the exact result each must give: its status, how
   * many candidates (for `unknown`), and how many requests it makes. Include sequences where the
   * listing is incomplete or unreadable: those must never be `proven_absent`.
   */
  lookups?: Record<string, { call: Call<Lookup<unknown>>; idOf: (value: unknown) => string; scenarios: ReadonlyArray<LookupScenario> }>;
}

export interface LookupScenario {
  name: string;
  replies: readonly FakeReply[];
  /** The exact result: the found object's id, or the candidates' ids (in any order). */
  expect:
    | { status: 'found'; id: string; calls: number }
    | { status: 'proven_absent'; calls: number }
    | { status: 'unknown'; candidateIds: readonly string[]; calls: number };
  /** True when the replies leave the listing incomplete or unreadable. */
  incomplete?: boolean;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface TestApi {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void> | void) => void;
  expect: (value: unknown, message?: string) => any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const RECURRING: readonly RecurringStatus[] = ['active', 'pending_first_payment', 'in_dunning', 'blocked', 'canceled', 'ended', 'unknown'];
const PAYMENT: readonly ProviderPaymentStatus[] = ['succeeded', 'failed', 'unknown'];
/** Values no provider documents. A total map sends each to `unknown`. */
const UNDOCUMENTED: readonly unknown[] = [
  undefined, null, -1, 0, 1, 99, 2.5, Number.NaN,
  '', 'Foo', '0', '1', ' 0', '00', 'true', 'false', 'constructor', '__proto__', 'toString',
  {}, [], true, false,
];

function checkError(expect: TestApi['expect'], r: ProviderResult<unknown>, kind: ProviderErrorKind, where: string) {
  expect(r.ok, `${where}: must fail`).toBe(false);
  if (r.ok) return;
  expect(r.error.kind, where).toBe(kind);
  expect(r.error.retryable, `${where}: retryable must be the core default for ${kind}`).toBe(PROVIDER_ERROR_RETRYABLE[kind]);
  expect(typeof r.error.message === 'string' && r.error.message.length > 0, `${where}: message`).toBe(true);
}

export function runConformance(target: ConformanceTarget, { describe, it, expect }: TestApi): void {
  const faults = [...TRANSPORT_FAULTS, ...target.providerFaults];

  describe(`${target.name} conformance`, () => {
    for (const [name, call] of Object.entries(target.mutations)) {
      describe(`mutation ${name}`, () => {
        for (const fault of faults) {
          it(`${fault.name} → ${fault.mutation}, one request, never unavailable`, async () => {
            const { fetch, calls } = faultFetch([fault.reply]);
            const r = await call(fetch);
            checkError(expect, r, fault.mutation, `${name} / ${fault.name}`);
            expect(r.ok === false && r.error.kind === 'unavailable', 'a mutation is never unavailable').toBe(false);
            expect(calls(), 'an adapter never retries a mutation itself').toBe(1);
          });
        }
      });
    }

    for (const [name, call] of Object.entries(target.reads)) {
      describe(`read ${name}`, () => {
        for (const fault of faults) {
          it(`${fault.name} → ${fault.read}, never not_sent or unknown_outcome`, async () => {
            const { fetch } = faultFetch([fault.reply]);
            const r = await call(fetch);
            checkError(expect, r, fault.read, `${name} / ${fault.name}`);
            expect(r.ok === false && (r.error.kind === 'not_sent' || r.error.kind === 'unknown_outcome')).toBe(false);
          });
        }
      });
    }

    const rs = target.recurringStatus;
    if (rs) {
      describe('recurring status map', () => {
        it('maps every documented value explicitly', () => {
          for (const [v, want] of rs.documented) expect(rs.map(v), `recurring ${String(v)}`).toBe(want);
        });
        it('maps every undocumented value to unknown', () => {
          const documented = new Set(rs.documented.map(([x]) => x));
          for (const v of UNDOCUMENTED.filter((x) => !documented.has(x))) {
            expect(rs.map(v), `recurring ${JSON.stringify(v)}`).toBe('unknown');
          }
        });
        it('returns only core statuses', () => {
          for (const v of [...rs.documented.map(([x]) => x), ...UNDOCUMENTED]) expect(RECURRING.includes(rs.map(v))).toBe(true);
        });
      });
    }

    const ps = target.paymentStatus;
    if (ps) {
      describe('payment status map', () => {
        it('maps every documented value explicitly and anything else to unknown', () => {
          for (const [v, want] of ps.documented) expect(ps.map(v), `payment ${String(v)}`).toBe(want);
          const documented = new Set(ps.documented.map(([x]) => x));
          for (const v of UNDOCUMENTED.filter((x) => !documented.has(x))) {
            expect(ps.map(v), `payment ${JSON.stringify(v)}`).toBe('unknown');
          }
          for (const v of UNDOCUMENTED) expect(PAYMENT.includes(ps.map(v))).toBe(true);
        });
      });
    }

    for (const [name, lookup] of Object.entries(target.lookups ?? {})) {
      describe(`lookup ${name}`, () => {
        it('has a scenario where the listing is incomplete', () => {
          expect(lookup.scenarios.some((s) => s.incomplete), `${name}: no incomplete scenario`).toBe(true);
        });
        for (const scenario of lookup.scenarios) {
          it(`${scenario.name} → ${scenario.expect.status} in ${scenario.expect.calls} request(s)`, async () => {
            const { fetch, calls } = faultFetch(scenario.replies);
            const r = await lookup.call(fetch);
            expect(r.ok, `${name} / ${scenario.name}: must answer`).toBe(true);
            if (!r.ok) return;
            if (scenario.incomplete) expect(r.value.status, 'absence is proven only by a complete listing').not.toBe('proven_absent');
            const want = scenario.expect;
            expect(r.value.status, `${name} / ${scenario.name}`).toBe(want.status);
            if (r.value.status === 'found' && want.status === 'found') {
              expect(lookup.idOf(r.value.value), `${name} / ${scenario.name}: found`).toBe(want.id);
            }
            if (r.value.status === 'unknown' && want.status === 'unknown') {
              expect(r.value.candidates.map(lookup.idOf).sort(), `${name} / ${scenario.name}: candidates`).toEqual([...want.candidateIds].sort());
            }
            expect(calls(), `${name} / ${scenario.name}: requests`).toBe(scenario.expect.calls);
          });
        }
      });
    }
  });
}
