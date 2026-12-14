/**
 * Reading values the caller or a custom fetch handed us without running their code: own data
 * properties only, never a getter, an iterator, a species constructor or a Proxy trap.
 */

/** An own property that is an accessor: reading it would run code, so it proves nothing. */
export const ACCESSOR: unique symbol = Symbol('accessor');

/**
 * An own property: its value, undefined when there is none, or ACCESSOR for a getter or setter.
 * Never inherited, never runs a getter. An accessor is not "absent": callers that need a field to
 * be absent check `=== undefined`, which ACCESSOR fails.
 */
export function own(o: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  if (!d) return undefined;
  return 'value' in d ? d.value : ACCESSOR;
}

export const hasOwn = (o: object, key: PropertyKey) => Object.getOwnPropertyDescriptor(o, key) !== undefined;

/**
 * Node's `util.types.isProxy` where the runtime has it (Node 22.3+ through
 * `process.getBuiltinModule`); undefined elsewhere. A Proxy's traps can report any length or
 * element, and nothing else in the language tells one from its target.
 */
const isProxy: ((v: unknown) => boolean) | undefined = (() => {
  try {
    const p = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util = p?.getBuiltinModule?.('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined;
    return typeof util?.types?.isProxy === 'function' ? util.types.isProxy : undefined;
  } catch {
    return undefined;
  }
})();

/**
 * The elements of a real array, read once by index up to its own `length`. Null for anything
 * else: not an array, a Proxy, a missing or accessor element.
 * - `proof`: the array must be shown not to be a Proxy; where the runtime cannot tell, it proves
 *   nothing (null).
 * - `input`: the caller's own value: a Proxy is refused where the runtime can tell; elsewhere the
 *   one reading is what is checked and used, so what is sent and reported agree.
 */
export function arrayElements(v: unknown, mode: 'proof' | 'input'): unknown[] | null {
  if (!Array.isArray(v)) return null;
  if (isProxy ? isProxy(v) : mode === 'proof') return null;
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
