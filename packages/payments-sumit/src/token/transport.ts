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
 * - HTTP 401 / 403 whose body names no payment or document            → `unauthorized`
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
 * The request is sent exactly once. Redirects are not followed (`redirect: 'manual'`), and the
 * body is a one-shot stream: Node's fetch (undici) silently sends a buffered body again after
 * some answers (HTTP 421 Misdirected Request, checked on Node 22.19: two POSTs, the caller sees
 * only the second answer), and a stream cannot be replayed. The body is a single chunk of known
 * bytes, so nothing about it is lost.
 *
 * A Success is final only when it is clean: HTTP 200, `Status` Success, no error message in
 * `UserErrorMessage` or `TechnicalErrorDetails`, and a body read strictly (src/token/json.ts):
 * no object names a key twice (`JSON.parse` keeps the last of two keys, which would hide one of
 * two answers) and every number is exactly what its text says (`1e-999` is not 0).
 *
 * Every failure of a mutation carries, as `evidence`, the ids its body named (the caller's
 * `evidenceOf`, over every occurrence of every key), whatever made the answer unclear, a 401 or
 * 403 included.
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
import { mergeEvidence, parseStrict, valuesAt, type JsonTree, type StrictJson } from './json.js';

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
 * What one error in the chain says about sending, from its own fields only:
 * - 'not_sent': a not-sent pair (code and syscall), or an AggregateError (a not-sent code or
 *   none, no syscall) whose every attempt says 'not_sent';
 * - 'unclear': any other code, syscall or attempt list (one with a hole included), and any error
 *   that names none of them but is not a plain TypeError (a TimeoutError, an AbortError, a
 *   custom error): the request may have left;
 * - 'silent': fetch's own wrapper, a TypeError naming no code, syscall or attempt list.
 */
function sendingFact(e: object, depth: number): 'not_sent' | 'unclear' | 'silent' {
  const { code, syscall, errors } = e as { code?: unknown; syscall?: unknown; errors?: unknown };
  if (errors !== undefined) {
    if (!Array.isArray(errors) || errors.length === 0 || syscall !== undefined) return 'unclear';
    if (code !== undefined && !(typeof code === 'string' && NOT_SENT_CODES.has(code))) return 'unclear';
    // Every index, holes included: `every` would skip a hole and prove nothing about it.
    for (let k = 0; k < errors.length; k++) {
      if (!Object.hasOwn(errors, k) || !provablyNotSent(errors[k], depth + 1)) return 'unclear';
    }
    return 'not_sent';
  }
  if (code === undefined && syscall === undefined) return e instanceof TypeError && e.constructor === TypeError ? 'silent' : 'unclear';
  return isNotSentPair(code, syscall) ? 'not_sent' : 'unclear';
}

/**
 * Whether the error proves the request never left: see NOT_SENT. Every error in the `cause`
 * chain is checked and all must agree: at least one says 'not_sent' and none says 'unclear'.
 */
function provablyNotSent(e: unknown, depth = 0): boolean {
  let sawNotSent = false;
  for (let x: unknown = e; x !== undefined && x !== null; x = (x as { cause?: unknown }).cause, depth++) {
    if (typeof x !== 'object' || depth > 5) return false;
    const fact = sendingFact(x, depth);
    if (fact === 'unclear') return false;
    if (fact === 'not_sent') sawNotSent = true;
  }
  return sawNotSent;
}

/** Whether any object in the JSON text names a key twice (the text must parse). */
export function hasDuplicateKeys(text: string): boolean {
  return parseStrict(text).duplicateKey;
}

/** A body that fetch sends once: a stream cannot be replayed. */
function oneShotBody(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** An error field that says nothing: absent, null or empty. */
const isBlank = (v: unknown) => v === undefined || v === null || v === '';

function statusOf(v: unknown): 'success' | 'business' | 'technical' | undefined {
  if (v === 0 || v === 'Success') return 'success';
  if (v === 1 || v === 'BusinessError') return 'business';
  if (v === 2 || v === 'TechnicalError') return 'technical';
  return undefined;
}

type Kind<C extends CallKind> = C extends 'read' ? ReadErrorKind : MutationErrorKind;

/**
 * POST `body` (plus Credentials) to `path` and return `Data` of a clean Success envelope.
 * `Data` is returned as `unknown`: the caller validates its shape. `evidenceOf` names the ids
 * in a body's `Data`; it is applied to the body of every unclear answer.
 */
export async function callSumit<C extends CallKind>(
  config: SumitTransportConfig,
  kind: C,
  path: string,
  body: Record<string, unknown>,
  evidenceOf: (data: JsonTree) => Record<string, string> = () => ({})
): Promise<ProviderResult<unknown, Kind<C>>> {
  const isRead = kind === 'read';
  let evidence: Record<string, string> = {};
  const lost = (message: string, extra: { httpStatus?: number; providerCode?: string } = {}) =>
    providerError((isRead ? 'unavailable' : 'unknown_outcome') as Kind<C>, message, { ...extra, ...(isRead ? {} : { evidence }) });

  // Everything that can fail before sending is done here, outside the network try: such a
  // failure is ours, and nothing reached SUMIT.
  let init: RequestInit;
  try {
    init = {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: oneShotBody(JSON.stringify({ Credentials: { CompanyID: config.companyId, APIKey: config.apiKey }, ...body })),
      duplex: 'half',
      signal: AbortSignal.timeout(config.timeoutMs),
    } as RequestInit;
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

  // The body is read, and the ids of every `Data` in it kept as evidence (every occurrence of a
  // key named twice included), before the HTTP status or anything else decides the answer.
  const httpStatus = res.status;
  const unauthorized = httpStatus === 401 || httpStatus === 403;
  let parsed: StrictJson | undefined;
  let parseError: string | undefined;
  try {
    parsed = parseStrict(await res.text());
  } catch (e) {
    parseError = e instanceof Error ? e.message : String(e);
  }
  if (parsed) evidence = mergeEvidence(valuesAt(parsed.tree, ['Data']).map((d) => evidenceOf(d)));
  if (unauthorized) {
    // Refused credentials apply nothing, unless the body itself names what was done.
    if (isRead || Object.keys(evidence).length === 0) {
      return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
    }
    return lost(`SUMIT ${path}: HTTP ${httpStatus}, and the body names a payment or document`, { httpStatus });
  }
  if (!parsed) return lost(`SUMIT ${path}: HTTP ${httpStatus}, the response is not JSON (${parseError})`, { httpStatus });
  const envelope = parsed.value;
  const isEnvelope = !!envelope && typeof envelope === 'object' && !Array.isArray(envelope);
  if (httpStatus !== 200) return lost(`SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
  if (!isEnvelope) return lost(`SUMIT ${path}: the response is not an envelope`, { httpStatus });
  if (parsed.duplicateKey) return lost(`SUMIT ${path}: the response names a key twice`, { httpStatus });
  if (parsed.lossyNumber) return lost(`SUMIT ${path}: the response has a number that cannot be read exactly`, { httpStatus });
  const env = envelope as Record<string, unknown>;
  const status = statusOf(env.Status);
  const detail = str(env.UserErrorMessage) ?? str(env.TechnicalErrorDetails);
  const providerCode = typeof env.Status === 'number' || typeof env.Status === 'string' ? String(env.Status) : undefined;
  const extra = { httpStatus, ...(providerCode !== undefined ? { providerCode } : {}) };

  if (status === 'success') {
    if (detail === undefined && isBlank(env.UserErrorMessage) && isBlank(env.TechnicalErrorDetails)) return providerOk(env.Data);
    return lost(`SUMIT ${path}: Success with an error message${detail ? ` (${detail})` : ''}`, extra);
  }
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
