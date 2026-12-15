// Read the manifest out of an npm tarball with npm's own tar library (node-tar 7, the major npm 11
// depends on), so the path of every entry is the effective one npm sees: PAX ("x") and GNU ("L")
// long-name records included. A hand-rolled reader trusted the raw header name.
//
// npm (pacote) extracts a tarball with strip: 1 and reads package.json from the result, so two
// different entry paths can land on the same file ("package/./package.json", "other/package.json").
// Every entry must therefore be canonical: under package/, with no empty, "." or ".." segment.
// Then the effective path of each entry is unique, and "package/package.json" is the manifest.
// The paths must also stay unique where the tarball is unpacked: Windows and macOS fold case, and
// Windows drops a trailing dot or space from a name, and macOS does not distinguish Unicode
// normalization forms, so "package/Package.json" would land on the manifest there. Every entry
// must land on its own file: two entries with one folded path are refused, and so is a path
// listed twice (unpacking keeps the last bytes, so the archive says two things about that file).
// A name is also either a file or a directory, never both: "package/dist" and
// "package/dist/a.js" cannot both be unpacked.
import { Parser } from 'tar';

const MANIFEST = 'package/package.json';

/**
 * One path segment as a file system that folds case and normalization might store it: NFC, then
 * upper and lower case repeated until nothing changes, then without trailing dots and spaces.
 * One pass of upper-then-lower already joins pairs lower case alone keeps apart (final and
 * medial sigma); repeating it joins chains such as "ẞ" → "ß" → "ss". It is not Unicode case
 * folding: it uses the runtime's case mappings (its ICU Unicode version) and joins some pairs
 * folding keeps apart (dotless "ı" and "i"). No file system's exact rule is reproduced here;
 * the aim is to be at least as strict as the ones npm packages land on, and a stricter rule only
 * refuses an archive npm pack would not make.
 */
function foldSegment(segment) {
  let s = segment.normalize('NFC');
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.toUpperCase().toLowerCase().normalize('NFC');
  }
  return s.replace(/[. ]+$/, '');
}

/** The path an entry lands on where names fold as in foldSegment. */
const folded = (path) => path.replace(/\/$/, '').split('/').map(foldSegment).join('/');

/** Every proper parent of a folded path: "a/b/c" -> ["a", "a/b"]. */
const parentsOf = (key) => key.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/** package/<segment>/..., each segment non-empty and not "." or "..". */
function isCanonical(path, isDirectory) {
  const p = isDirectory ? path.replace(/\/$/, '') : path;
  if (isDirectory && p === 'package') return true;
  const parts = p.split('/');
  return parts.length >= 2 && parts[0] === 'package' && parts.slice(1).every((s) => s !== '' && s !== '.' && s !== '..');
}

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
    /** folded path -> the first exact path seen for it */
    const seen = new Map();
    /** folded paths that must be directories, and folded paths of entries that are not */
    const dirs = new Set();
    const files = new Set();
    parser.on('entry', (entry) => {
      const path = entry.path;
      if (!isCanonical(path, entry.type === 'Directory')) {
        reject(new Error(`tarball entry path is not canonical under package/: ${JSON.stringify(path)}`));
        entry.resume();
        return;
      }
      const key = folded(path);
      const before = seen.get(key);
      if (before !== undefined) {
        reject(
          new Error(
            before === path
              ? `tarball entry ${JSON.stringify(path)} is listed twice`
              : `tarball entries ${JSON.stringify(before)} and ${JSON.stringify(path)} collide where names fold case or normalization`
          )
        );
        entry.resume();
        return;
      }
      seen.set(key, path);
      const isDir = entry.type === 'Directory';
      const parents = parentsOf(key);
      if ((!isDir && dirs.has(key)) || (isDir && files.has(key)) || parents.some((p) => files.has(p))) {
        reject(new Error(`tarball entry ${JSON.stringify(path)} names a path that is both a file and a directory`));
        entry.resume();
        return;
      }
      for (const p of parents) dirs.add(p);
      if (isDir) dirs.add(key);
      else files.add(key);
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
