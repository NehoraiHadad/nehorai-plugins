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
export const isProxy: ((v: unknown) => boolean) | undefined = (() => {
  try {
    const p = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util = p?.getBuiltinModule?.('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined;
    return typeof util?.types?.isProxy === 'function' ? util.types.isProxy : undefined;
  } catch {
    return undefined;
  }
})();

/** Whether a value is shown not to be a Proxy: where the runtime cannot tell, it is not. */
export const provenNotProxy = (v: unknown): boolean => isProxy !== undefined && !isProxy(v);

/**
 * A plain copy of a caller's value (`structuredClone`, a web standard): data only, no class, no
 * getter, no iterator or species, read once. A Proxy anywhere inside cannot be cloned, so it is
 * refused on every runtime, as is anything else that is not plain data. Null when refused.
 */
export function snapshot<T>(v: T): T | null {
  try {
    return structuredClone(v);
  } catch {
    return null;
  }
}

/**
 * The elements of a real array, shown not to be a Proxy, read once by index up to its own
 * `length`. Null for anything else: not an array, a Proxy or one the runtime cannot rule out, a
 * missing or accessor element. For proof (an error a custom fetch threw), not for caller input
 * (see snapshot).
 */
export function arrayElements(v: unknown): unknown[] | null {
  if (!Array.isArray(v) || !provenNotProxy(v)) return null;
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
