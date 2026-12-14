// Read one file out of an npm tarball (.tgz: a gzipped ustar archive), with no dependency.
import zlib from 'node:zlib';

/**
 * @param {Buffer} tgz
 * @param {string} entry e.g. "package/package.json"
 * @returns {string | undefined} the entry's text, or undefined when the archive has no such entry
 * @throws when the archive is not gzip or a header is corrupt
 */
export function readTarEntry(tgz, entry) {
  const tar = zlib.gunzipSync(tgz);
  const field = (h, from, len) => h.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '');
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) return undefined; // end of archive
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(field(h, 148, 8).trim(), 8) !== sum) throw new Error(`corrupt tar header at offset ${off}`);
    const size = parseInt(field(h, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`corrupt tar size at offset ${off}`);
    const prefix = field(h, 345, 155);
    const name = prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100);
    const type = String.fromCharCode(h[156] || 48);
    const start = off + 512;
    if (start + size > tar.length) throw new Error(`truncated tar entry ${name}`);
    if (name === entry && (type === '0' || type === '\0')) return tar.subarray(start, start + size).toString('utf8');
    off = start + Math.ceil(size / 512) * 512;
  }
  throw new Error('tar archive has no end marker');
}
