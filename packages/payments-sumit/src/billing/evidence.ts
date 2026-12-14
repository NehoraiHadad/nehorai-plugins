/**
 * What a mutation's answer body shows, for `evidence` and for HTTP 401/403. Pure, iterative.
 *
 * Every id the body names anywhere, not only where a schema puts one: an answer that is unclear
 * may be unclear because its shape is not the documented one, and its ids are then exactly what
 * reconciliation needs. A key is an id key when it is `ID` or ends in `ID` or `IDs` (SUMIT's
 * naming throughout the swagger; a citizen id is not one); its positive int64 literals are kept as their exact text, under
 * the dotted path they were read at (`Data.Payment.ID`), every occurrence of a key named twice
 * included. Card data is never an id key, so it is never copied.
 *
 * `executed`: the body shows the call carried out, with or without a readable id: a valid
 * payment, an authorization number, a document link, or an id of something made (anything but a
 * customer or a payment method, which exist before the call).
 */
import { JsonNumber, JsonObject, type JsonTree } from './json.js';
import { idText } from './read.js';

export interface AnswerEvidence {
  /** Ids the body names, keyed by the dotted path they were read at, comma-joined. */
  ids: Record<string, string>;
  executed: boolean;
}

/** SUMIT's id keys; a holder's citizen id is personal data, never evidence. */
const isIdKey = (key: string) => /IDs?$/.test(key) && !/CitizenID$/i.test(key);

/** A key in a path: plain when it is a plain name, else quoted, so two different paths never read alike. */
const step = (path: string, key: string) => {
  const k = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? key : JSON.stringify(key);
  return path === '' ? k : `${path}.${k}`;
};
const EXISTS_BEFORE = /(?:CustomerID|PaymentMethod\.ID)$/;

/** `prefix`: the path `tree` was read at (`Data` for a Data tree), so keys read the same either way. */
export function answerEvidence(tree: JsonTree, prefix = ''): AnswerEvidence {
  const ids = new Map<string, Set<string>>();
  let executed = false;
  const stack: Array<{ node: JsonTree; path: string; idKey: boolean }> = [{ node: tree, path: prefix, idKey: false }];
  while (stack.length > 0) {
    const { node, path, idKey } = stack.pop()!;
    // Children are pushed last first, so they are visited, and ids listed, in the body's order.
    if (node instanceof JsonObject) {
      const children: Array<{ node: JsonTree; path: string; idKey: boolean }> = [];
      for (const [key, values] of node.entries) {
        const at = step(path, key);
        for (const v of values) {
          if (key === 'ValidPayment' && v === true) executed = true;
          if ((key === 'AuthNumber' || key === 'DocumentDownloadURL') && typeof v === 'string' && v !== '') executed = true;
          children.push({ node: v, path: at, idKey: isIdKey(key) });
        }
      }
      for (let k = children.length - 1; k >= 0; k--) stack.push(children[k]!);
    } else if (Array.isArray(node)) {
      // A list of ids keeps its key (comma-joined); an object or list inside a list is indexed, so
      // each id stays with the element it was read from.
      for (let k = node.length - 1; k >= 0; k--) {
        const child = node[k]!;
        const nested = child instanceof JsonObject || Array.isArray(child);
        stack.push({ node: child, path: nested ? `${path}[${k}]` : path, idKey });
      }
    } else if (idKey && node instanceof JsonNumber) {
      const id = idText(node);
      if (id !== null) {
        const set = ids.get(path) ?? new Set<string>();
        set.add(id);
        ids.set(path, set);
        if (!EXISTS_BEFORE.test(path)) executed = true;
      }
    }
  }
  return { ids: Object.fromEntries([...ids].map(([k, v]) => [k, [...v].join(',')])), executed };
}
