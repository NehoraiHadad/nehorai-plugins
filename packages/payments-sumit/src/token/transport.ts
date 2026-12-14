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
 * - the connection was never made (DNS failure, connection refused)   → `not_sent`
 * - HTTP 401 / 403                                                     → `unauthorized`
 * - `Status` BusinessError with no `Data`                              → `rejected`
 * - anything else that is not a well-formed Success: a timeout, a reset, a redirect, any other
 *   non-2xx (5xx, 429, 400, ...), a body that is not JSON or not an envelope, TechnicalError, an
 *   unrecognized Status, a BusinessError that carries `Data` (it may describe a payment or
 *   standing order that was made)                                       → `unknown_outcome`
 *
 * A mutation that was sent and not clearly answered may have been applied. It is resolved by a
 * reference lookup, never by sending it again (rule M3). UNVERIFIED: that a BusinessError without
 * Data means SUMIT applied nothing. It is the documented "business" refusal (a decline, invalid
 * input), and is mapped to `rejected` on that basis; the sandbox checklist confirms it.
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

/** Connection errors that happen before any byte of the request reaches SUMIT. */
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

/** The `cause.code` of a fetch failure (undici puts the socket error in `cause`). */
function errorCode(e: unknown): string | undefined {
  for (let x: unknown = e, depth = 0; x && typeof x === 'object' && depth < 5; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function statusOf(v: unknown): 'success' | 'business' | 'technical' | undefined {
  if (v === 0 || v === 'Success') return 'success';
  if (v === 1 || v === 'BusinessError') return 'business';
  if (v === 2 || v === 'TechnicalError') return 'technical';
  return undefined;
}

/** `Data` that says anything at all: not absent, null, or an empty object or array. */
function hasData(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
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
    if (code && NOT_SENT_CODES.has(code)) {
      return providerError((isRead ? 'unavailable' : 'not_sent') as Kind<C>, message, { providerCode: code });
    }
    return lost(message, code ? { providerCode: code } : {});
  }

  if (res.status === 401 || res.status === 403) {
    return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${res.status}`, { httpStatus: res.status });
  }
  if (res.status < 200 || res.status > 299) return lost(`SUMIT ${path}: HTTP ${res.status}`, { httpStatus: res.status });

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
  if (status === 'business' && (isRead || !hasData(env.Data))) {
    return providerError('rejected' as Kind<C>, `SUMIT ${path}: ${detail ?? 'BusinessError'}`, extra);
  }
  const why =
    status === 'business'
      ? `BusinessError that carries Data${detail ? ` (${detail})` : ''}; it may describe work that was done`
      : status === 'technical'
        ? `TechnicalError${detail ? `: ${detail}` : ''}`
        : `unrecognized Status ${providerCode ?? typeof env.Status}`;
  return lost(`SUMIT ${path}: ${why}`, extra);
}
