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
import { arrayElements, hasOwn, own, provenNotProxy } from './plain.js';
import { withoutSecret } from './secret.js';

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

/** Write hundredths without converting the price to a floating point number. */
export class RawAmount {
  readonly digits: string;

  constructor(minor: number) {
    if (!Number.isSafeInteger(minor) || minor < 0) throw new Error('Invalid minor amount');
    const digits = String(minor).padStart(3, '0');
    this.digits = (digits.slice(0, -2) + '.' + digits.slice(-2)).replace(/0+$/, '').replace(/\.$/, '');
  }
}

/**
 * JSON text of a request we build (plain objects, arrays, strings, finite numbers, booleans, null,
 * RawId or RawAmount), with each number written as its digits. Anything else is our bug and throws before
 * sending.
 */
export function requestJson(body: unknown): string {
  if (body instanceof RawId || body instanceof RawAmount) return body.digits;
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
 * Node's internal error subclasses (checked live on Node 22.19): a prototype directly over `base`,
 * not a Proxy, whose own keys are an accessor `constructor` (never called) and, for aggregates,
 * Node's `kIsNodeError` symbol. Only its keys and descriptors are read.
 */
function isNodeSubclassProto(proto: unknown, base: object, withNodeSymbol: boolean): boolean {
  if (!proto || typeof proto !== 'object' || !provenNotProxy(proto) || Object.getPrototypeOf(proto) !== base) return false;
  const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor');
  if (!ctor || typeof ctor.get !== 'function') return false;
  const keys = Reflect.ownKeys(proto);
  return withNodeSymbol ? keys.length === 2 && keys.some((k) => typeof k === 'symbol' && k.description === 'kIsNodeError') : keys.length === 1;
}

/**
 * An error shown plain before anything else of it is read: not a Proxy, with an accepted
 * prototype (an intrinsic, or Node's subclass of one) and no own `Symbol.toStringTag`, so the
 * brand check reads nobody's code; then made by an Error constructor (`[object Error]`).
 */
function isPlainError(e: unknown, accept: (proto: unknown) => boolean): e is object {
  if (!e || typeof e !== 'object' || !provenNotProxy(e)) return false;
  if (!accept(Object.getPrototypeOf(e)) || hasOwn(e, Symbol.toStringTag)) return false;
  return Object.prototype.toString.call(e) === '[object Error]';
}

const isFetchError = (p: unknown) => p === TypeError.prototype;
const isSocketError = (p: unknown) => p === Error.prototype || isNodeSubclassProto(p, Error.prototype, false);
const isAggregateError = (p: unknown) => p === AggregateError.prototype || isNodeSubclassProto(p, AggregateError.prototype, true);

/**
 * Whether a body that did not parse could still be JSON cut short: it opens an array or a string, is
 * a number (and is nothing but number), or it is the start of `true`, `false` or `null`.
 * "forbidden" or "403 Forbidden" cannot.
 */
function couldBeJson(text: string): boolean {
  const t = text.trim();
  // A number cut short is all number (nothing may follow a top-level number but whitespace).
  const number = /^-?\d*(?:\.\d*)?(?:[eE][+-]?\d*)?$/.test(t) && /\d|^-$/.test(t);
  return /^[["]/.test(t) || number || ['true', 'false', 'null'].some((w) => t.length > 0 && w.startsWith(t));
}

/** The message undici's fetch gives the TypeError it wraps a network failure in (Node 22.19). */
const FETCH_FAILED = 'fetch failed';

/** One socket error that names a not-sent code and system call, and nothing behind it. */
function isNotSentAttempt(e: unknown): boolean {
  if (!isPlainError(e, isSocketError) || hasOwn(e, 'errors') || hasOwn(e, 'cause')) return false;
  const code = own(e, 'code');
  const syscall = own(e, 'syscall');
  return typeof code === 'string' && typeof syscall === 'string' && Object.hasOwn(NOT_SENT, syscall) && NOT_SENT[syscall]!.includes(code);
}

/**
 * Whether the error proves the request never left. Only one shape does: fetch's own TypeError
 * (exactly, with undici's message "fetch failed", naming no code of its own) whose cause is either
 * one not-sent socket error, or an AggregateError (plain, or Node's subclass) naming at most a
 * not-sent code and no system call, whose every attempt, at every index, is a not-sent socket
 * error. Every object is shown plain (isPlainError: not a Proxy, a known prototype) before any
 * field of it is read, and fields are own data properties only: a getter, a trap or a prototype of
 * anyone's making disproves the shape. Where the runtime cannot tell a Proxy, nothing is proven.
 * Anything else may have followed a sent request: a timeout, an abort, a wrapper, a reset.
 */
export function provablyNotSent(e: unknown): boolean {
  if (!isPlainError(e, isFetchError) || own(e, 'message') !== FETCH_FAILED) return false;
  if (hasOwn(e, 'code') || hasOwn(e, 'syscall') || hasOwn(e, 'errors')) return false;
  const cause = own(e, 'cause');
  if (isNotSentAttempt(cause)) return true;
  if (!isPlainError(cause, isAggregateError)) return false;
  if (hasOwn(cause, 'syscall') || hasOwn(cause, 'cause')) return false;
  const code = own(cause, 'code');
  if (code !== undefined && !(typeof code === 'string' && NOT_SENT_CODES.has(code))) return false;
  const attempts = arrayElements(own(cause, 'errors'));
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
  const r = await call(config, kind, path, body);
  if (r.ok) return r;
  // A message is for logs: SUMIT's own error text, or a custom fetch's, may echo the key we sent.
  return { ok: false, error: { ...r.error, message: withoutSecret(r.error.message, config.apiKey) } };
}


async function call<C extends CallKind>(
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
    // Decided first, on one reading: describing the error afterwards may run its code (a trap,
    // a getter), and that must not change what was decided.
    try {
      notSent = provablyNotSent(e);
    } catch {
      notSent = false;
    }
    try {
      code = errorCode(e);
    } catch {
      code = undefined;
    }
    const message = `SUMIT ${path}: ${describe(e)}${code ? ` (${code})` : ''}`;
    if (notSent) return providerError((isRead ? 'unavailable' : 'not_sent') as Kind<C>, message, { providerCode: code });
    return lost(message, code ? { providerCode: code } : {});
  }

  // The body is read before anything decides the answer, and what every `Data` in it shows is
  // kept: a 401 or 403 that names a payment, or shows one made, is not a plain refusal.
  // A Response may be anything a custom fetch returns: reading it must not throw out of a sent
  // call. The body is read whatever the status, so its evidence is kept even when the status is lost.
  let httpStatus: number | undefined;
  let statusError: string | undefined;
  try {
    const st: unknown = res.status;
    if (typeof st !== 'number' || !Number.isInteger(st)) throw new Error(`status ${describe(st)}`);
    httpStatus = st;
  } catch (e) {
    statusError = describe(e);
  }
  let text: string | undefined;
  let parsed: StrictJson | undefined;
  let parseError: string | undefined;
  try {
    const body: unknown = await res.text();
    if (typeof body !== 'string') throw new Error('the body is not text');
    text = body;
    parsed = parseStrict(body);
  } catch (e) {
    parseError = describe(e);
  }
  if (parsed && !isRead) evidence = answerEvidence(parsed.tree);
  if (httpStatus === undefined) return lost(`SUMIT ${path}: the response status cannot be read (${statusError})`);

  if (httpStatus === 401 || httpStatus === 403) {
    if (isRead) return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
    // A mutation's refusal is proven only by a body that says nothing of a call carried out:
    // - one that cannot be JSON and holds none (empty, or a gateway's text with no `{`): the
    //   request was refused before SUMIT answered it;
    // - a whole envelope, every field present and in its form, stating an error with `Data` null.
    // A body that cannot be read, JSON cut short (it starts like JSON), any other JSON value, or an
    // envelope saying Success or carrying data contradicts it.
    const notJson = text !== undefined && parsed === undefined && !couldBeJson(text) && !text.includes('{');
    const env = parsed && !parsed.duplicateKey && parsed.tree instanceof JsonObject && unknownKeys(parsed.tree, ENVELOPE).length === 0 ? parsed.tree : undefined;
    const said = env ? statusOf(field(env, 'Status')) : undefined;
    const data = env ? field(env, 'Data') : undefined;
    const statedError =
      env !== undefined &&
      (said === 'business' || said === 'technical') &&
      data === null &&
      ENVELOPE.every((k) => field(env, k) !== undefined) &&
      isMessage(field(env, 'UserErrorMessage')) &&
      isMessage(field(env, 'TechnicalErrorDetails'));
    if (notJson || statedError) return providerError('unauthorized' as Kind<C>, `SUMIT ${path}: HTTP ${httpStatus}`, { httpStatus });
    return lost(`SUMIT ${path}: HTTP ${httpStatus}, and the body does not state a refusal with nothing done`, { httpStatus });
  }
  // The parser's message quotes the body; the length says enough for a log.
  if (!parsed) return lost(`SUMIT ${path}: HTTP ${httpStatus}, the response is not JSON (${text === undefined ? `unreadable: ${parseError}` : `${text.length} characters`})`, { httpStatus });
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
