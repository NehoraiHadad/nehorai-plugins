/**
 * A strict reading of a SUMIT response body. `JSON.parse` keeps only the last value of a key
 * named twice and rounds a number it cannot hold exactly (`1.00000000000000001` → 1,
 * `1e-999` → 0), so on its own it can turn an answer we cannot read into one we can. This
 * reader parses the same grammar and reports both defects, and it keeps every occurrence of
 * every key in a tree of its own (`JsonTree`) so evidence can be taken from all of them.
 */

/** An object of the tree: each key with every value it was given, in order. */
export class JsonObject {
  readonly entries = new Map<string, JsonTree[]>();
}
export type JsonTree = null | boolean | number | string | JsonTree[] | JsonObject;

export interface StrictJson {
  /** What `JSON.parse` returns for the same text. */
  value: unknown;
  /** Every occurrence of every key. */
  tree: JsonTree;
  /** Some object names a key twice. */
  duplicateKey: boolean;
  /** Some number literal does not denote exactly the number it parses to. */
  lossyNumber: boolean;
}

/** The decimal a number literal denotes, as digits without leading or trailing zeros and an exponent. */
function decimal(literal: string): { negative: boolean; digits: string; exponent: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!m) return { negative: false, digits: 'NaN', exponent: 0 };
  const [, sign, int, frac = '', exp = '0'] = m;
  let digits = int + frac;
  let exponent = Number(exp) - frac.length;
  const lead = digits.match(/^0*/)![0].length;
  digits = digits.slice(lead);
  const trail = digits.match(/0*$/)![0].length;
  digits = digits.slice(0, digits.length - trail);
  exponent += trail;
  if (digits === '') return { negative: false, digits: '0', exponent: 0 };
  return { negative: sign === '-', digits, exponent };
}

/** Whether the number literal denotes exactly the double it parses to. */
export function isExactNumber(literal: string): boolean {
  const n = Number(literal);
  if (!Number.isFinite(n)) return false;
  // The shortest literal JavaScript gives for n names the same decimal only when no digit was lost.
  const a = decimal(literal);
  const b = decimal(Object.is(n, -0) ? '0' : String(n).replace(/e\+?/, 'e'));
  return a.negative === b.negative && a.digits === b.digits && a.exponent === b.exponent;
}

const LITERAL = /true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Throws a SyntaxError where `JSON.parse` would. */
export function parseStrict(text: string): StrictJson {
  const value: unknown = JSON.parse(text);
  let i = 0;
  let duplicateKey = false;
  let lossyNumber = false;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
  };
  const str = (): string => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const read = (): JsonTree => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const o = new JsonObject();
      ws();
      if (text[i] === '}') {
        i++;
        return o;
      }
      for (;;) {
        ws();
        const key = str();
        ws();
        i++; // ':'
        const v = read();
        const seen = o.entries.get(key);
        if (seen) {
          duplicateKey = true;
          seen.push(v);
        } else o.entries.set(key, [v]);
        ws();
        if (text[i++] === '}') return o;
      }
    }
    if (c === '[') {
      i++;
      const a: JsonTree[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return a;
      }
      for (;;) {
        a.push(read());
        ws();
        if (text[i++] === ']') return a;
      }
    }
    if (c === '"') return str();
    LITERAL.lastIndex = i;
    const token = LITERAL.exec(text)![0];
    i += token.length;
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null') return null;
    if (!isExactNumber(token)) lossyNumber = true;
    return Number(token);
  };
  const tree = read();
  return { value, tree, duplicateKey, lossyNumber };
}

/** Every value reached by `path` in the tree, through every occurrence of each key. */
export function valuesAt(tree: JsonTree, path: readonly string[]): JsonTree[] {
  let nodes: JsonTree[] = [tree];
  for (const key of path) nodes = nodes.flatMap((n) => (n instanceof JsonObject ? (n.entries.get(key) ?? []) : []));
  return nodes;
}

/** The tree of a value that came from `JSON.parse` (each key once). */
export function treeOf(v: unknown): JsonTree {
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(treeOf);
  if (v && typeof v === 'object') {
    const o = new JsonObject();
    for (const [k, x] of Object.entries(v)) o.entries.set(k, [treeOf(x)]);
    return o;
  }
  return null;
}

/** Evidence from several readings, each key with every distinct value, comma-joined. */
export function mergeEvidence(parts: readonly Record<string, string>[]): Record<string, string> {
  const all = new Map<string, Set<string>>();
  for (const p of parts) for (const [k, v] of Object.entries(p)) for (const x of v.split(',')) (all.get(k) ?? all.set(k, new Set()).get(k)!).add(x);
  return Object.fromEntries([...all].map(([k, vs]) => [k, [...vs].join(',')]));
}
