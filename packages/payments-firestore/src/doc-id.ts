import { createHash } from 'node:crypto';

/** Firestore caps document IDs at 1,500 UTF-8 bytes. */
const MAX_DOC_ID_BYTES = 1500;

/**
 * Turn any record id into a legal Firestore document id.
 *
 * Firestore forbids `/`, `.`, `..`, `__.*__`, empty strings and ids over 1,500 UTF-8 bytes.
 * Prefixing normal ids with `r:` rules out empty, `.`, `..` and `__.*__`, keeps ids readable in
 * the console and leaves a disjoint `h:` namespace for overlong ids (SHA-256).
 */
export function encodeDocId(id: string): string {
  if (typeof id !== 'string') throw new TypeError(`record id must be a string, got ${typeof id}`);
  const escaped = id.replace(/[%\/\0]/g, (ch) => (ch === '%' ? '%25' : ch === '/' ? '%2F' : '%00'));
  const raw = `r:${escaped}`;
  if (Buffer.byteLength(raw, 'utf8') <= MAX_DOC_ID_BYTES) return raw;
  return `h:${createHash('sha256').update(id, 'utf8').digest('hex')}`;
}

/** Reverse {@link encodeDocId} for normal (`r:`) ids; returns null for hashed (`h:`) ids. */
export function decodeDocId(docId: string): string | null {
  if (!docId.startsWith('r:')) return null;
  return docId.slice(2).replace(/%(00|2F|25)/g, (_m, hex: string) => (hex === '25' ? '%' : hex === '2F' ? '/' : '\0'));
}
