/**
 * One SUMIT API call, classified into the core's typed error kinds.
 *
 * SUMIT answers every call with the envelope `{ Status, UserErrorMessage, TechnicalErrorDetails,
 * Data }`, where `Status` is `Teva.Common.ResponseStatus`: Success 0, BusinessError 1,
 * TechnicalError 2 (swagger: https://api.sumit.co.il/swagger/v1/swagger.json). .NET serializes
 * an enum as its number or its name, so both are accepted, and nothing else.
 *
 * Mutations (calls that may move money or create a standing order):
 * - the request could not be built (our input)                        → `invalid_request`, nothing sent
 * - the connection was never made: a DNS lookup (`getaddrinfo`) or a connect (`connect`) failed
 *   with one of the codes below, both named on the same error           → `not_sent`
 * - HTTP 401 / 403                                                     → `unauthorized`
 * - anything else that is not a well-formed Success in an HTTP 200 (the only response the swagger
 *   documents for these operations): a timeout, a reset, a socket error in any other phase, a
 *   redirect, any other status (202, 206, 5xx, 429, 400, ...), a body that is not JSON or not an
 *   envelope, TechnicalError, an unrecognized Status, and BusinessError
 *                                                                       → `unknown_outcome`
 *
 * A mutation that was sent and not clearly answered may have been applied. It is resolved by a
 * reference lookup, never by sending it again (rule M3). BusinessError is among them: SUMIT does
 * not document that it means nothing was applied (UNVERIFIED, docs/sandbox-checklist.md). A
 * declined card is a Success whose payment has `ValidPayment: false`, decided by the caller.
 *
 * Redirects are not followed (`redirect: 'manual'`): following one would send the POST again.
 *
 * Reads: every failure but 401/403 and BusinessError is `unavailable`, never `not_sent` or
 * `unknown_outcome`, since a read changes nothing.
 */
import {
  providerError,
  providerOk,
  type MutationErrorKind,
  type ProviderResult,
  type ReadErrorKind,
} from '@nehorai/payments';

export type CallKind = 'read' | 'mutation';

export interface SumitTransportConfig {
  companyId: number;
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  fetch: typeof fetch;
}

/**
 * Failures that happen before any byte of the request can reach SUMIT: the system call and the
 * code, named together on one error. The same code in another phase (a `read`, a `write`)
 * proves nothing. Checked on Node 22.19: fetch puts the socket error in `cause`
 * (`{ code: 'ENOTFOUND', syscall: 'getaddrinfo' }`, `{ code: 'ECONNREFUSED', syscall: 'connect' }`);
 * for a host with several addresses `cause` is an AggregateError whose `errors` each carry
 * the code and syscall, and only when every attempt provably failed to connect was nothing sent.
 */
const NOT_SENT: Readonly<Record<string, readonly string[]>> = {
  getaddrinfo: ['ENOTFOUND', 'EAI_AGAIN'],
  connect: ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'],
};

/** The first error in the cause chain that names a code, for the message. */
function errorCode(e: unknown): string | undefined {
  for (let x: unknown = e, depth = 0; x && typeof x === 'object' && depth < 5; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}

const isNotSentPair = (code: unknown, syscall: unknown) =>
  typeof code === 'string' && typeof syscall === 'string' && Object.hasOwn(NOT_SENT, syscall) && NOT_SENT[syscall].includes(code);
const NOT_SENT_CODES = new Set(Object.values(NOT_SENT).flat());

/**
 * Whether the error proves the request never left: see NOT_SENT. Every fact on the way must agree:
 * an error with a system call must be a not-sent pair; an AggregateError (which carries its first
 * attempt's code and no system call) must carry a not-sent code, and every attempt in it must be
 * provably not sent.
 */
function provablyNotSent(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== 'object' || depth > 5) return false;
  const { code, syscall, errors, cause } = e as { code?: unknown; syscall?: unknown; errors?: unknown; cause?: unknown };
  if (syscall !== undefined) return isNotSentPair(code, syscall) && errors === undefined;
  if (Array.isArray(errors)) {
    if (code !== undefined && !(typeof code === 'string' && NOT_SENT_CODES.has(code))) return false;
    return errors.length > 0 && errors.every((x) => provablyNotSent(x, depth + 1));
  }
  if (code !== undefined) return false;
  return provablyNotSent(cause, depth + 1);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function statusOf(v: unknown): 'success' | 'business' | 'technical' | undefined {
  if (v === 0 || v === 'Success') return 'success';
  if (v === 1 || v === 'BusinessError') return 'business';
  if (v === 2 || v === 'TechnicalError') return 'technical';
  return undefined;
}

type Kind<C extends CallKind> = C extends 'read' ? ReadErrorKind : MutationErrorKind;

/**
 * POST `body` (plus Credentials) to `path` and return `Data` of a Success envelope.
 * `Data` is returned as `unknown`: the caller validates its shape.
 */
export async function callSumit<C extends CallKind>(
  config: SumitTransportConfig,
  kind: C,
  path: string,
  body: Record<string, unknown>
): Promise<ProviderResult<unknown, Kind<C>>> {
  const isRead = kind === 'read';
  const lost = (message: string, extra: { httpStatus?: number; providerCode?: string } = {}) =>
    providerError((isRead ? 'unavailable' : 'unknown_outcome') as Kind<C>, message, extra);

  // Everything that can fail before sending is done here, outside the network try: such a
  // failure is ours, and nothing reached SUMIT.
  let init: RequestInit;
  try {
    init = {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ Credentials: { CompanyID: config.companyId, APIKey: config.apiKey }, ...body }),
      signal: AbortSignal.timeout(config.timeoutMs),
    };
  } catch (e) {
    return providerError('invalid_request' as Kind<C>, `SUMIT ${path}: the request could not be built (${e instanceof Error ? e.message : String(e)})`);
  }

  let res: Response;
  try {
    res = await config.fetch(`${config.baseUrl}${path}`, init);
  } catch (e) {
    const code = errorCode(e);
    const message = `SUMIT ${path}: ${e instanceof Error ? e.message : String(e)}${code ? ` (${code})` : ''}`;
    if (provablyNotSent(e)) {
      return providerError((isRead ? 'unavailable' : 'not_sent') as Kind<C>, message, { providerCode: code });
    }
    return lost(message, code ? { providerCode: code } : {});
  }

  if (res.status === 401 || res.status === 403) {
    return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${res.status}`, { httpStatus: res.status });
  }
  if (res.status !== 200) return lost(`SUMIT ${path}: HTTP ${res.status}`, { httpStatus: res.status });

  let envelope: unknown;
  try {
    envelope = JSON.parse(await res.text());
  } catch (e) {
    return lost(`SUMIT ${path}: the response is not JSON (${e instanceof Error ? e.message : String(e)})`, { httpStatus: res.status });
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return lost(`SUMIT ${path}: the response is not an envelope`, { httpStatus: res.status });
  }
  const env = envelope as Record<string, unknown>;
  const status = statusOf(env.Status);
  const detail = str(env.UserErrorMessage) ?? str(env.TechnicalErrorDetails);
  const providerCode = typeof env.Status === 'number' || typeof env.Status === 'string' ? String(env.Status) : undefined;
  const extra = { httpStatus: res.status, ...(providerCode !== undefined ? { providerCode } : {}) };

  if (status === 'success') return providerOk(env.Data);
  if (status === 'business' && isRead) {
    return providerError('rejected' as Kind<C>, `SUMIT ${path}: ${detail ?? 'BusinessError'}`, extra);
  }
  const why =
    status === 'business'
      ? `BusinessError${detail ? ` (${detail})` : ''}; SUMIT does not document that nothing was applied`
      : status === 'technical'
        ? `TechnicalError${detail ? `: ${detail}` : ''}`
        : `unrecognized Status ${providerCode ?? typeof env.Status}`;
  return lost(`SUMIT ${path}: ${why}`, extra);
}
