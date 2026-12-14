/**
 * A strict, iterative reading of a SUMIT response body.
 *
 * `JSON.parse` keeps only the last value of a key named twice, and it turns every number into a
 * double: an int64 id past 2^53 comes back as a different id, and `1.005` is not the decimal it
 * says. So the body is read into a tree of its own:
 * - every occurrence of every key is kept (`JsonObject.entries`), and a key named twice is
 *   reported;
 * - every number keeps its literal text (`JsonNumber`): ids and amounts are read from the text,
 *   never from a rounded double.
 *
 * Nothing here recurses: the parser keeps its own stack, so any body `JSON.parse` accepts is read
 * without exhausting the call stack, however deeply it nests. `JSON.parse` runs first, as the
 * grammar check (V8's parser is iterative too: checked on Node 22.19 with 2 000 000 levels), so
 * this reader only walks text that is known to be valid JSON.
 */

/** A number, as its literal text. */
export class JsonNumber {
  constructor(readonly literal: string) {}
}

/** An object: each key with every value it was given, in order. */
export class JsonObject {
  readonly entries = new Map<string, JsonTree[]>();
}

export type JsonTree = null | boolean | string | JsonNumber | JsonTree[] | JsonObject;

export interface StrictJson {
  tree: JsonTree;
  /** Some object names a key twice. */
  duplicateKey: boolean;
}

const LITERAL = /true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WS = /[ \t\n\r]*/y;

/** Throws a SyntaxError where `JSON.parse` would. */
export function parseStrict(text: string): StrictJson {
  JSON.parse(text);
  let i = 0;
  let duplicateKey = false;
  const ws = () => {
    WS.lastIndex = i;
    WS.exec(text);
    i = WS.lastIndex;
  };
  // A string ends at the first quote preceded by an even number of backslashes. Found with
  // indexOf, not a regular expression: V8's regex engine can exhaust the stack on a long string.
  const string = (): string => {
    let end = i + 1;
    for (;;) {
      end = text.indexOf('"', end);
      let slashes = 0;
      while (text.charCodeAt(end - 1 - slashes) === 92) slashes++;
      if (slashes % 2 === 0) break;
      end++;
    }
    const literal = text.slice(i, end + 1);
    i = end + 1;
    return JSON.parse(literal) as string;
  };
  const scalar = (): JsonTree => {
    if (text[i] === '"') return string();
    LITERAL.lastIndex = i;
    const token = LITERAL.exec(text)![0];
    i += token.length;
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null') return null;
    return new JsonNumber(token);
  };

  // Each open container, with the key its next value goes under (objects only).
  type Frame = { node: JsonObject; key: string } | { node: JsonTree[] };
  const stack: Frame[] = [];
  let root: JsonTree = null;
  let done = false;

  const put = (v: JsonTree) => {
    const top = stack[stack.length - 1];
    if (!top) {
      root = v;
      done = true;
      return;
    }
    if (Array.isArray(top.node)) {
      top.node.push(v);
      return;
    }
    const frame = top as { node: JsonObject; key: string };
    const seen = frame.node.entries.get(frame.key);
    if (seen) {
      duplicateKey = true;
      seen.push(v);
    } else frame.node.entries.set(frame.key, [v]);
  };

  /** After a value: close finished containers, then read the next key (objects) or value. */
  const afterValue = (): boolean => {
    for (;;) {
      ws();
      const top = stack[stack.length - 1];
      if (!top) return false;
      const c = text[i++];
      if (c === ',') {
        if (!Array.isArray(top.node)) {
          ws();
          (top as { key: string }).key = string();
          ws();
          i++; // ':'
        }
        return true;
      }
      // '}' or ']': the container is finished, and is itself a value of its parent.
      stack.pop();
      put(top.node);
      if (done) return false;
    }
  };

  for (;;) {
    ws();
    const c = text[i];
    if (c === '{' || c === '[') {
      i++;
      ws();
      const empty = text[i] === (c === '{' ? '}' : ']');
      if (c === '{') {
        const node = new JsonObject();
        if (empty) {
          i++;
          put(node);
        } else {
          const key = string();
          ws();
          i++; // ':'
          stack.push({ node, key });
          continue;
        }
      } else {
        const node: JsonTree[] = [];
        if (empty) {
          i++;
          put(node);
        } else {
          stack.push({ node });
          continue;
        }
      }
    } else put(scalar());
    if (done || !afterValue()) break;
  }
  return { tree: root, duplicateKey };
}

/** Every value reached by `path`, through every occurrence of each key. */
export function valuesAt(tree: JsonTree, path: readonly string[]): JsonTree[] {
  let nodes: JsonTree[] = [tree];
  for (const key of path) nodes = nodes.flatMap((n) => (n instanceof JsonObject ? (n.entries.get(key) ?? []) : []));
  return nodes;
}

/**
 * The one value of `key`, or undefined when the key is absent. Callers read only bodies already
 * checked for duplicate keys; a key named twice still reads as its first value.
 */
export function field(o: JsonObject, key: string): JsonTree | undefined {
  return o.entries.get(key)?.[0];
}

/** The keys of `o` that are not in `known`. */
export function unknownKeys(o: JsonObject, known: readonly string[]): string[] {
  return [...o.entries.keys()].filter((k) => !known.includes(k));
}
