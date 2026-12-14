// Read the manifest out of an npm tarball with npm's own tar library (node-tar 7, the major npm 11
// depends on), so the path of every entry is the effective one npm sees: PAX ("x") and GNU ("L")
// long-name records included. A hand-rolled reader trusted the raw header name.
import { Parser } from 'tar';

const MANIFEST = 'package/package.json';

/**
 * The text of package/package.json. The archive must parse completely and hold exactly one
 * regular file at that effective path.
 * @param {Buffer} tgz
 * @returns {Promise<string>}
 */
export function readTarballManifest(tgz) {
  return new Promise((resolve, reject) => {
    const found = [];
    const parser = new Parser({
      strict: true,
      onwarn: (code, message) => reject(new Error(`unreadable tarball: ${code} ${message}`)),
    });
    parser.on('entry', (entry) => {
      const path = entry.path.replace(/^\.\//, '').replace(/\/+$/, '');
      if (path !== MANIFEST) {
        entry.resume();
        return;
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile') {
        reject(new Error(`${MANIFEST} is a ${entry.type}, not a file`));
        entry.resume();
        return;
      }
      const chunks = [];
      entry.on('data', (c) => chunks.push(c));
      entry.on('end', () => found.push(Buffer.concat(chunks).toString('utf8')));
    });
    parser.on('error', reject);
    parser.on('end', () => {
      if (found.length === 1) resolve(found[0]);
      else reject(new Error(`expected exactly one ${MANIFEST}, found ${found.length}`));
    });
    parser.end(tgz);
  });
}
