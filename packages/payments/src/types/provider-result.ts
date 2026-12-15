/**
 * Typed provider results (payments-architecture §4 "Typed provider results").
 *
 * Every provider call returns a `ProviderResult`: either a value, or a `ProviderError` whose
 * `kind` says what the caller may conclude. The app and the core branch on `kind` only, never
 * on provider strings: `providerCode` and `httpStatus` are for logs and support.
 *
 * Additive: nothing here changes an existing API. Adapters adopt it method by method.
 */

/**
 * What a failed provider call proves.
 *
 * - `not_found`: the provider affirmatively says the resource does not exist, through its
 *   documented error body. An empty or HTML 404 is not that; it is `unavailable`.
 * - `rejected`: a definitive business refusal (declined, invalid state). Nothing was applied.
 * - `unavailable`: READS ONLY. The read failed or its body was unusable; retry the read.
 * - `not_sent`: MUTATIONS ONLY. Provably not applied: the request never left (DNS failure,
 *   connection refused, local validation).
 * - `unknown_outcome`: MUTATIONS ONLY. The request may have been applied: any 5xx, a timeout,
 *   a lost or malformed response after the request was sent. Resolve it by lookup, never by
 *   sending the mutation again as if it had not happened.
 * - `invalid_request`: our bug; the request is wrong and retrying it unchanged cannot help.
 * - `unauthorized`: the credentials were refused.
 */
export type ProviderErrorKind =
  | 'not_found'
  | 'rejected'
  | 'unavailable'
  | 'not_sent'
  | 'unknown_outcome'
  | 'invalid_request'
  | 'unauthorized';

/** Kinds a read may fail with. A read changes nothing, so it is never `not_sent` or `unknown_outcome`. */
export type ReadErrorKind = Exclude<ProviderErrorKind, 'not_sent' | 'unknown_outcome'>;

/** Kinds a mutation may fail with. Once sent, a mutation is never merely `unavailable`. */
export type MutationErrorKind = Exclude<ProviderErrorKind, 'unavailable'>;

export interface ProviderError<K extends ProviderErrorKind = ProviderErrorKind> {
  kind: K;
  /**
   * Whether the same call may simply be made again. `unknown_outcome` is never retryable:
   * the outcome must first be resolved by lookup.
   */
  retryable: boolean;
  /** Human-readable, for logs. */
  message: string;
  /** The provider's own code, for logs and support only. The app never branches on it. */
  providerCode?: string;
  /** For logs only. */
  httpStatus?: number;
  /**
   * Provider ids the response named (a payment, a customer, a document, a standing order) when
   * the outcome is still uncertain, for reconciliation and the operator: the lookup and the hold
   * start from them. Facts as read, never a decision on their own.
   */
  evidence?: Readonly<Record<string, string>>;
}

export type ProviderResult<T, K extends ProviderErrorKind = ProviderErrorKind> =
  | { ok: true; value: T }
  | { ok: false; error: ProviderError<K> };

export type ReadResult<T> = ProviderResult<T, ReadErrorKind>;
export type MutationResult<T> = ProviderResult<T, MutationErrorKind>;

/** Default retryability per kind. */
export const PROVIDER_ERROR_RETRYABLE: Readonly<Record<ProviderErrorKind, boolean>> = Object.freeze({
  not_found: false,
  rejected: false,
  unavailable: true,
  not_sent: true,
  unknown_outcome: false,
  invalid_request: false,
  unauthorized: false,
});

export function providerOk<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function providerError<K extends ProviderErrorKind>(
  kind: K,
  message: string,
  extra: { providerCode?: string; httpStatus?: number; evidence?: Readonly<Record<string, string>> } = {}
): { ok: false; error: ProviderError<K> } {
  const error: ProviderError<K> = { kind, retryable: PROVIDER_ERROR_RETRYABLE[kind], message };
  if (extra.providerCode !== undefined) error.providerCode = extra.providerCode;
  if (extra.httpStatus !== undefined) error.httpStatus = extra.httpStatus;
  if (extra.evidence !== undefined && Object.keys(extra.evidence).length > 0) error.evidence = { ...extra.evidence };
  return { ok: false, error };
}

// ============================================================================
// Listings and lookups
// ============================================================================

/**
 * A listing. `complete` is false when any page failed, a page cap was hit, or the window was
 * truncated: an item missing from an incomplete listing proves nothing.
 */
export interface Listing<T> {
  items: T[];
  complete: boolean;
}

/**
 * A lookup by our own reference (rule M3). An adapter returns `proven_absent` only from a
 * complete listing with nothing that may be ours, stamped with `listedFrom`: when it began
 * reading that listing. It describes the listing as of then: whether it permits a create depends
 * on the operation's visibility bound (rule N2), so decide that with {@link lookupPermitsCreate},
 * never from the status alone.
 */
export type Lookup<T> =
  | { status: 'found'; value: T }
  | { status: 'proven_absent'; listedFrom: Date }
  | {
      status: 'unknown';
      /** Why absence could not be proven, e.g. an incomplete listing or ambiguous matches. */
      reason: string;
      /** Items that may be ours but cannot be identified as ours. */
      candidates: T[];
    };

// ============================================================================
// Statuses with an explicit `unknown`
// ============================================================================

/**
 * A provider payment's outcome. An unmapped or missing provider value is `unknown`, never a
 * guess; `unknown` blocks every decision that needs a definite status (rule M4).
 */
export type ProviderPaymentStatus = 'succeeded' | 'failed' | 'unknown';

/**
 * A provider-side recurring item (SUMIT standing order, PayPal agreement), as a core status.
 *
 * - `active`: billing on schedule.
 * - `pending_first_payment`: created, first charge not yet made. Live.
 * - `in_dunning`: a charge failed and the provider is retrying or in grace. Live.
 * - `blocked`: billing stopped after failed payments, but it resumes when the payment method
 *   is updated. Live, not terminal (SUMIT status 3, rule N30).
 * - `canceled` / `ended`: terminal.
 * - `unknown`: unmapped. May bill (rule M4).
 */
export type RecurringStatus =
  | 'active'
  | 'pending_first_payment'
  | 'in_dunning'
  | 'blocked'
  | 'canceled'
  | 'ended'
  | 'unknown';

/** Statuses after which the provider will not bill again on its own. */
export const TERMINAL_RECURRING_STATUSES: readonly RecurringStatus[] = Object.freeze(['canceled', 'ended']);

/**
 * Whether the provider may still bill this item. `unknown` may bill (rule M4): only a known
 * terminal status, or a confirmed cancel, ends ownership.
 */
export function recurringMayBill(status: RecurringStatus): boolean {
  return !TERMINAL_RECURRING_STATUSES.includes(status);
}

// ============================================================================
// Per-operation capabilities (rules M2, N2)
// ============================================================================

/**
 * How an operation is made safe to repeat.
 * - `provider_key`: the provider deduplicates by an idempotency key we send.
 * - `reference_lookup`: the provider has no key; we stamp our reference and look it up before
 *   any new attempt.
 * - `none`: the operation does not move money or create anything; repeating it is harmless.
 */
export type IdempotencyMode = 'provider_key' | 'reference_lookup' | 'none';

export interface OperationCapability {
  idempotency: IdempotencyMode;
  /** For `provider_key`: how long the provider keeps the key, in hours, when documented. */
  keyRetentionHours?: number;
  /**
   * The provider's documented bound, in seconds, on how long after a call its result may take to
   * appear in the listings a lookup reads; null when none is documented. Without one, absence
   * from a listing never proves an uncertain mutation was not applied (rule N2).
   */
  visibilityBoundSeconds: number | null;
  /** Whether this operation moves money. */
  movesMoney: boolean;
}

export type OperationCapabilities<Op extends string> = Readonly<Record<Op, OperationCapability>>;

const dateTime = Date.prototype.getTime;

/**
 * A real, valid Date's own time, or null. Read through Date.prototype.getTime, so a getTime the
 * object overrides, or an object that only inherits from Date.prototype, cannot change it.
 */
function timeOf(d: unknown): number | null {
  let t: number;
  try {
    t = dateTime.call(d);
  } catch {
    return null;
  }
  return Number.isFinite(t) ? t : null;
}

/** An own data property's value: never a getter's, never an inherited one. */
function ownValue(o: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d && 'value' in d ? d.value : undefined;
}

/**
 * Whether a lookup permits creating the operation (again), rule N2. Only a well-formed
 * `proven_absent` (nothing named in it) can, only for an operation whose provider documents a
 * visibility bound, and only when its listing was read at least that bound after the attempt
 * ended (`attemptEndedAt`: when the caller stopped waiting) and not in the future: a listing read
 * earlier may not show the lost create yet. Without a bound, an uncertain outcome goes to an
 * operator hold instead. Anything malformed permits nothing.
 *
 * The bound is counted from when the caller stopped waiting, the last moment it knows of. A
 * provider whose bound counts from another moment (when it received the call) is safe only if
 * that moment cannot be later; the adapter that declares the bound states it.
 */
export function lookupPermitsCreate(lookup: Lookup<unknown>, capability: OperationCapability, attemptEndedAt: Date, now: Date = new Date()): boolean {
  // Exactly two own data properties on a plain object: nothing hidden, inherited or computed.
  if (!lookup || typeof lookup !== 'object') return false;
  const proto = Object.getPrototypeOf(lookup);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(lookup);
  if (keys.length !== 2 || !keys.includes('status') || !keys.includes('listedFrom')) return false;
  if (ownValue(lookup, 'status') !== 'proven_absent') return false;
  const bound = capability.visibilityBoundSeconds;
  if (bound === null || typeof bound !== 'number' || !Number.isFinite(bound) || bound < 0) return false;
  const listed = timeOf(ownValue(lookup, 'listedFrom'));
  const ended = timeOf(attemptEndedAt);
  const current = timeOf(now);
  if (listed === null || ended === null || current === null || listed > current) return false;
  return listed - ended >= bound * 1000;
}
