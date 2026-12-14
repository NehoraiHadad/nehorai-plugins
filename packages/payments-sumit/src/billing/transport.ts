/**
 * One SUMIT API call, classified into the core's typed error kinds.
 *
 * SUMIT answers every call with the envelope `{ Status, UserErrorMessage, TechnicalErrorDetails,
 * Data }` (swagger, `additionalProperties: false`), where `Status` is `Teva.Common.ResponseStatus`,
 * an integer: Success 0, BusinessError 1, TechnicalError 2.
 *
 * Mutations (calls that may move money or change a standing order):
 * - the request could not be built (our input)                          → `invalid_request`, nothing sent
 * - fetch's own TypeError around a DNS lookup or a connect that failed
 *   with a not-sent code, or around a real AggregateError whose every
 *   attempt did (see provablyNotSent)                                  → `not_sent`
 * - HTTP 401 / 403 whose body shows nothing done                        → `unauthorized`
 * - anything else that is not a clean Success in an HTTP 200 (the only response the swagger
 *   documents): a timeout, a reset, a redirect, any other status, a body that is not a closed
 *   envelope, a key named twice, TechnicalError, BusinessError, a Status that is not 0, 1 or 2
 *                                                                         → `unknown_outcome`
 *
 * A mutation that was sent and not clearly answered may have been applied: it is resolved by a
 * lookup, never by sending it again (rule M3). BusinessError is among them: SUMIT does not
 * document that it means nothing was applied.
 *
 * The request is sent exactly once. Redirects are not followed, and the body is a one-shot
 * stream: Node's fetch (undici) sends a buffered body again after some answers (HTTP 421, checked
 * on Node 22.19), and a stream cannot be replayed.
 *
 * Every failure of a mutation carries, as `evidence`, every id its body named anywhere
 * (evidence.ts), whatever made the answer unclear.
 *
 * Reads: every failure but 401/403 and BusinessError is `unavailable`, since a read changes
 * nothing.
 */
import { providerError, providerOk, type MutationErrorKind, type ProviderResult, type ReadErrorKind } from '@nehorai/payments';
import { answerEvidence, type AnswerEvidence } from './evidence.js';
import { JsonNumber, JsonObject, field, parseStrict, unknownKeys, type JsonTree, type StrictJson } from './json.js';

export type CallKind = 'read' | 'mutation';

export interface SumitTransportConfig {
  companyId: number;
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  fetch: typeof fetch;
}


/**
 * A request body. Ids are passed as {@link RawId}, written as their exact digits: an int64 past
 * 2^53 is not a JavaScript number.
 */
export class RawId {
  constructor(readonly digits: string) {
    if (!/^[1-9]\d{0,18}$/.test(digits) || BigInt(digits) > 9_223_372_036_854_775_807n) throw new Error(`not an id: ${digits}`);
  }
}

/**
 * JSON text of a request we build (plain objects, arrays, strings, finite numbers, booleans, null,
 * RawId), with each RawId written as its digits. Anything else is our bug and throws before
 * sending.
 */
export function requestJson(body: unknown): string {
  if (body instanceof RawId) return body.digits;
  if (body === null || typeof body === 'boolean' || typeof body === 'string') return JSON.stringify(body);
  if (typeof body === 'number') {
    if (!Number.isFinite(body)) throw new Error('a request number is not finite');
    return JSON.stringify(body);
  }
  if (Array.isArray(body)) return `[${body.map(requestJson).join(',')}]`;
  if (typeof body === 'object' && Object.getPrototypeOf(body) === Object.prototype) {
    const parts = Object.entries(body as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${JSON.stringify(k)}:${requestJson(v)}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`a request value of type ${typeof body} cannot be sent`);
}

/** An own property that is an accessor: reading it would run code, so it proves nothing. */
const ACCESSOR: unique symbol = Symbol('accessor');

/**
 * An own property: its value, undefined when there is none, or ACCESSOR for a getter or setter.
 * Never inherited, never runs a getter. An accessor is not "absent": callers that need a field to
 * be absent check `=== undefined`, which ACCESSOR fails.
 */
function own(o: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  if (!d) return undefined;
  return 'value' in d ? d.value : ACCESSOR;
}
const hasOwn = (o: object, key: PropertyKey) => Object.getOwnPropertyDescriptor(o, key) !== undefined;

/**
 * The elements of an array, by its own `length` data property: `length` of an array is
 * non-configurable, so even a Proxy must report it truthfully (a Proxy invariant), and every index
 * below it is then read. Null when not an array, or when an element is missing or an accessor.
 */
function ownElements(v: unknown): unknown[] | null {
  if (!Array.isArray(v)) return null;
  const len = Object.getOwnPropertyDescriptor(v, 'length');
  if (!len || !('value' in len) || typeof len.value !== 'number') return null;
  const out: unknown[] = [];
  for (let k = 0; k < len.value; k++) {
    const x = own(v, k);
    if (x === undefined || x === ACCESSOR) return null;
    out.push(x);
  }
  return out;
}

/**
 * Failures that happen before any byte of the request can reach SUMIT: the system call and the
 * code, named together on one socket error. The same code in another phase proves nothing.
 * Checked on Node 22.19: fetch throws its own TypeError whose `cause` is the socket error
 * (`{ code: 'ENOTFOUND', syscall: 'getaddrinfo' }`, `{ code: 'ECONNREFUSED', syscall: 'connect' }`);
 * for a host with several addresses `cause` is an AggregateError whose `errors` are the attempts.
 */
const NOT_SENT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  getaddrinfo: Object.freeze(['ENOTFOUND', 'EAI_AGAIN']),
  connect: Object.freeze(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']),
});
const NOT_SENT_CODES: ReadonlySet<string> = new Set(Object.values(NOT_SENT).flat());

/**
 * An object the Error constructor made (it has the internal error slot), not one that only
 * inherits from Error.prototype: `Object.prototype.toString` reads the slot when no
 * `Symbol.toStringTag` is present to override it.
 */
function isRealError(e: unknown): e is object {
  if (!e || typeof e !== 'object' || Symbol.toStringTag in e) return false;
  return Object.prototype.toString.call(e) === '[object Error]';
}

/**
 * An AggregateError as Node makes it. Node's sockets throw an internal subclass (checked live on
 * Node 22.19: fetch to a refused localhost port, one attempt per address) whose prototype sits
 * directly over AggregateError.prototype and has exactly two own keys: `constructor`, an
 * accessor (never called here: reading it would run its code), and Node's `kIsNodeError`
 * symbol. A plain AggregateError is accepted too; any other subclass is not.
 */
function isAggregate(e: object): boolean {
  const proto: unknown = Object.getPrototypeOf(e);
  if (proto === AggregateError.prototype) return true;
  if (!proto || typeof proto !== 'object' || Object.getPrototypeOf(proto) !== AggregateError.prototype) return false;
  const keys = Reflect.ownKeys(proto);
  const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
  return (
    keys.length === 2 &&
    ctor !== undefined &&
    typeof ctor.get === 'function' &&
    keys.some((k) => typeof k === 'symbol' && k.description === 'kIsNodeError')
  );
}

/** The message undici's fetch gives the TypeError it wraps a network failure in (Node 22.19). */
const FETCH_FAILED = 'fetch failed';

/** One socket error that names a not-sent code and system call, and nothing behind it. */
function isNotSentAttempt(e: unknown): boolean {
  if (!isRealError(e) || hasOwn(e, 'errors') || hasOwn(e, 'cause')) return false;
  const code = own(e, 'code');
  const syscall = own(e, 'syscall');
  return typeof code === 'string' && typeof syscall === 'string' && Object.hasOwn(NOT_SENT, syscall) && NOT_SENT[syscall]!.includes(code);
}

/**
 * Whether the error proves the request never left. Only one shape does: fetch's own TypeError
 * (a real TypeError, exactly, with undici's message "fetch failed", naming no code of its own) whose cause is either one not-sent socket error,
 * or a real AggregateError (see isAggregate; not a look-alike with an `errors` field) naming at most a
 * not-sent code and no system call, whose every attempt, at every index, is a not-sent socket
 * error. Fields are read as own data properties only; a field that is a getter is never read and
 * disproves the shape (a getter can say anything). Anything else may have followed a sent
 * request: a timeout, an abort, a custom wrapper, a reset on any attempt.
 */
export function provablyNotSent(e: unknown): boolean {
  if (!isRealError(e) || Object.getPrototypeOf(e) !== TypeError.prototype || own(e, 'message') !== FETCH_FAILED) return false;
  if (hasOwn(e, 'code') || hasOwn(e, 'syscall') || hasOwn(e, 'errors')) return false;
  const cause = own(e, 'cause');
  if (isNotSentAttempt(cause)) return true;
  if (!isRealError(cause) || !isAggregate(cause)) return false;
  if (hasOwn(cause, 'syscall') || hasOwn(cause, 'cause')) return false;
  const code = own(cause, 'code');
  if (code !== undefined && !(typeof code === 'string' && NOT_SENT_CODES.has(code))) return false;
  const attempts = ownElements(own(cause, 'errors'));
  return attempts !== null && attempts.length > 0 && attempts.every(isNotSentAttempt);
}

/**
 * A thrown value as text, for a message only. Never throws: a thrown value may be anything, and a
 * sent mutation must still return its result.
 */
function describe(e: unknown): string {
  try {
    const m = e && typeof e === 'object' ? own(e, 'message') : undefined;
    return typeof m === 'string' ? m : typeof e === 'string' ? e : Object.prototype.toString.call(e);
  } catch {
    return 'an error that cannot be described';
  }
}

/** The first code in the cause chain, for the message only. */
function errorCode(e: unknown): string | undefined {
  for (let x: unknown = e, depth = 0; x && typeof x === 'object' && depth < 5; depth++) {
    const code = own(x, 'code');
    if (typeof code === 'string') return code;
    x = own(x, 'cause');
  }
  return undefined;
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

const ENVELOPE = Object.freeze(['Status', 'UserErrorMessage', 'TechnicalErrorDetails', 'Data']);

function statusOf(v: JsonTree | undefined): 'success' | 'business' | 'technical' | undefined {
  if (!(v instanceof JsonNumber)) return undefined;
  return v.literal === '0' ? 'success' : v.literal === '1' ? 'business' : v.literal === '2' ? 'technical' : undefined;
}

/** An error field: null, absent or a string (the swagger's `[null, string]`). */
const isMessage = (v: JsonTree | undefined): v is string | null | undefined => v === undefined || v === null || typeof v === 'string';
const says = (v: JsonTree | undefined): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

type Kind<C extends CallKind> = C extends 'read' ? ReadErrorKind : MutationErrorKind;

/**
 * POST `body` (plus Credentials) to `path` and return `Data` of a clean Success, as the strict
 * tree; undefined when the envelope has no `Data`. The caller judges its shape.
 */
export async function callSumit<C extends CallKind>(
  config: SumitTransportConfig,
  kind: C,
  path: string,
  body: Record<string, unknown>
): Promise<ProviderResult<JsonTree | undefined, Kind<C>>> {
  const isRead = kind === 'read';
  let evidence: AnswerEvidence = { ids: {}, executed: false };
  const lost = (message: string, extra: { httpStatus?: number; providerCode?: string } = {}) =>
    providerError((isRead ? 'unavailable' : 'unknown_outcome') as Kind<C>, message, { ...extra, ...(isRead ? {} : { evidence: evidence.ids }) });

  // Everything that can fail before sending is done here: such a failure is ours, nothing left.
  let init: RequestInit;
  try {
    init = {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: oneShotBody(requestJson({ Credentials: { CompanyID: config.companyId, APIKey: config.apiKey }, ...body })),
      duplex: 'half',
      signal: AbortSignal.timeout(config.timeoutMs),
    } as RequestInit;
  } catch (e) {
    return providerError('invalid_request' as Kind<C>, `SUMIT ${path}: the request could not be built (${describe(e)})`);
  }

  let res: Response;
  try {
    res = await config.fetch(`${config.baseUrl}${path}`, init);
  } catch (e) {
    // Reading a thrown value runs its code (a getter, a Proxy trap): if that throws, it proves nothing.
    let code: string | undefined;
    let notSent = false;
    try {
      code = errorCode(e);
      notSent = provablyNotSent(e);
    } catch {
      code = undefined;
      notSent = false;
    }
    const message = `SUMIT ${path}: ${describe(e)}${code ? ` (${code})` : ''}`;
    if (notSent) return providerError((isRead ? 'unavailable' : 'not_sent') as Kind<C>, message, { providerCode: code });
    return lost(message, code ? { providerCode: code } : {});
  }

  // The body is read before anything decides the answer, and what every `Data` in it shows is
  // kept: a 401 or 403 that names a payment, or shows one made, is not a plain refusal.
  // A Response may be anything a custom fetch returns: reading it must not throw out of a sent call.
  let httpStatus: number;
  try {
    httpStatus = res.status;
    if (!Number.isInteger(httpStatus)) throw new Error(`status ${String(httpStatus)}`);
  } catch (e) {
    return lost(`SUMIT ${path}: the response status cannot be read (${describe(e)})`);
  }
  let text: string | undefined;
  let parsed: StrictJson | undefined;
  let parseError: string | undefined;
  try {
    text = await res.text();
    parsed = parseStrict(text);
  } catch (e) {
    parseError = describe(e);
  }
  if (parsed && !isRead) evidence = answerEvidence(parsed.tree);

  if (httpStatus === 401 || httpStatus === 403) {
    if (isRead) return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
    // A mutation's refusal is proven only by a body that says nothing of a call carried out:
    // - one that is not JSON at all (a gateway's page or text, or nothing): the request was
    //   refused before SUMIT answered it;
    // - a whole JSON envelope stating an error, naming no id and showing nothing done.
    // A body that cannot be read, JSON cut short, or an envelope saying Success contradicts it.
    const notJson = text !== undefined && !/^\s*[[{"]/.test(text);
    const env = parsed && !parsed.duplicateKey && parsed.tree instanceof JsonObject ? parsed.tree : undefined;
    const said = env ? statusOf(field(env, 'Status')) : undefined;
    const statedError = (said === 'business' || said === 'technical') && Object.keys(evidence.ids).length === 0 && !evidence.executed;
    const refused = notJson || statedError;
    if (refused) return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
    return lost(`SUMIT ${path}: HTTP ${httpStatus}, and the body does not state a refusal with nothing done`, { httpStatus });
  }
  if (!parsed) return lost(`SUMIT ${path}: HTTP ${httpStatus}, the response is not JSON (${parseError})`, { httpStatus });
  if (httpStatus !== 200) return lost(`SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
  const env = parsed.tree;
  if (!(env instanceof JsonObject)) return lost(`SUMIT ${path}: the response is not an envelope`, { httpStatus });
  if (parsed.duplicateKey) return lost(`SUMIT ${path}: the response names a key twice`, { httpStatus });
  const extra = unknownKeys(env, ENVELOPE);
  if (extra.length > 0) return lost(`SUMIT ${path}: the envelope has fields the swagger does not: ${extra.join(', ')}`, { httpStatus });
  const user = field(env, 'UserErrorMessage');
  const technical = field(env, 'TechnicalErrorDetails');
  if (!isMessage(user) || !isMessage(technical)) return lost(`SUMIT ${path}: an error field is not text`, { httpStatus });
  const rawStatus = field(env, 'Status');
  const status = statusOf(rawStatus);
  const detail = says(user) ?? says(technical);
  const providerCode = rawStatus instanceof JsonNumber ? rawStatus.literal : undefined;
  const meta = { httpStatus, ...(providerCode !== undefined ? { providerCode } : {}) };

  if (status === 'success') {
    if (detail === undefined) return providerOk(field(env, 'Data'));
    return lost(`SUMIT ${path}: Success with an error message (${detail})`, meta);
  }
  if (status === 'business' && isRead) return providerError('rejected' as Kind<C>, `SUMIT ${path}: ${detail ?? 'BusinessError'}`, meta);
  const why =
    status === 'business'
      ? `BusinessError${detail ? ` (${detail})` : ''}; SUMIT does not document that nothing was applied`
      : status === 'technical'
        ? `TechnicalError${detail ? `: ${detail}` : ''}`
        : `unrecognized Status ${providerCode ?? 'of another type'}`;
  return lost(`SUMIT ${path}: ${why}`, meta);
}
