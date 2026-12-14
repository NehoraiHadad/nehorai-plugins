// Every PR that changes what a package ships must say how that package is released.
// `changeset status` only checks that *some* changeset exists (an unrelated or empty one passes),
// and it fails the version PR itself. This checks coverage per package instead.
import parseChangesetFile from '@changesets/parse';

/** Paths inside a package that are not shipped and need no release. */
const NOT_SHIPPED = [/(^|\/)__tests__\//, /\.test\.[cm]?[jt]sx?$/, /(^|\/)vitest\.config\.[cm]?[jt]s$/, /(^|\/)CHANGELOG\.md$/];

/**
 * The releases a changeset file declares, parsed by the same parser `changeset version` uses,
 * so a file that passes here cannot fail the release PR (an unquoted "@scope/name: patch" is
 * invalid YAML; an unknown bump type is rejected).
 * @param {string} text the .changeset/*.md contents
 * @returns {{ name: string, type: 'major' | 'minor' | 'patch' | 'none' }[]}
 * @throws when changesets cannot parse the file
 */
/**
 * Whether `changeset version` reads this path as a changeset: the filter of @changesets/read
 * 1.1.0 (a top-level .changeset/*.md, not hidden, not README.md in any case, not AGENTS.md,
 * CLAUDE.md or GEMINI.md). The coverage check and the release must count the same files.
 * @param {string} file repository-relative, "/"-separated
 */
export function isChangesetFile(file) {
  const m = /^\.changeset\/(?:pre\/)?([^/]+)$/.exec(file);
  if (!m) return false;
  const name = m[1];
  return !name.startsWith('.') && name.endsWith('.md') && !/^README\.md$/i.test(name) && !['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].includes(name);
}

export function parseChangeset(text) {
  return parseChangesetFile(text).releases.map((r) => ({ name: r.name, type: r.type }));
}

/**
 * Parse `git diff --name-status -z`. With -z git prints paths verbatim; without it, a path with
 * non-ASCII characters is quoted and escaped ("packages/x/\\327\\251.ts") and would match no package.
 * @param {string} out
 * @returns {{ status: string, file: string }[]}
 */
export function parseNameStatusZ(out) {
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '') break;
    changes.push({ status: parts[i], file: parts[i + 1] });
  }
  return changes;
}

/**
 * "packages/x" -> package name, for the packages that are released. A private package is never
 * published, so its changes need no changeset.
 * @param {{ name: string, dir: string, private?: boolean }[]} packages
 * @returns {Record<string, string>}
 */
export function packageDirsOf(packages) {
  return Object.fromEntries(packages.filter((p) => !p.private).map((p) => [p.dir, p.name]));
}

/**
 * @param {{
 *   changedFiles: string[],                      // paths changed between the base and HEAD
 *   packageDirs: Record<string, string>,         // "packages/payments-sumit" -> "@nehorai/payments-sumit"
 *   addedChangesets: Record<string, { name: string, type: string }[]>,  // added .changeset file -> its releases
 *   editedChangesets?: Record<string, { name: string, type: string }[]>, // edited ones: names checked, no coverage
 *   versionOnly: Set<string>,                    // packages whose package.json differs only in "version"
 * }} input
 * @returns {string[]} errors
 */
export function checkChangesetCoverage({ changedFiles, packageDirs, addedChangesets, editedChangesets = {}, versionOnly }) {
  // A "none" bump releases nothing, so it covers no shipped change; its name must still exist,
  // or `changeset version` fails.
  const covered = new Set(
    Object.values(addedChangesets)
      .flat()
      .filter((r) => r.type !== 'none')
      .map((r) => r.name)
  );
  const needs = new Map(); // package name -> first shipped file that changed

  for (const file of changedFiles) {
    const dir = Object.keys(packageDirs).find((d) => file.startsWith(`${d}/`));
    if (!dir) continue;
    const rel = file.slice(dir.length + 1);
    if (NOT_SHIPPED.some((re) => re.test(rel))) continue;
    const name = packageDirs[dir];
    // The version PR: `changeset version` changes only "version" (and writes CHANGELOG.md).
    if (rel === 'package.json' && versionOnly.has(name)) continue;
    if (!needs.has(name)) needs.set(name, file);
  }

  const errors = [];
  for (const [name, file] of needs) {
    if (!covered.has(name)) {
      errors.push(`${name} changed (${file}) but no changeset added in this PR releases it. Run \`pnpm changeset\`.`);
    }
  }
  for (const [file, releases] of Object.entries(addedChangesets)) {
    if (!releases.some((r) => r.type !== 'none')) {
      errors.push(`${file} releases no package. Remove it or name the packages it releases.`);
    }
  }
  // `changeset version` rejects a name it does not know, "none" included, in any changeset.
  for (const [file, releases] of [...Object.entries(addedChangesets), ...Object.entries(editedChangesets)]) {
    for (const { name: n } of releases) {
      if (!Object.values(packageDirs).includes(n)) errors.push(`${file} names ${n}, which is not a released package in this repo.`);
    }
  }
  return errors;
}
