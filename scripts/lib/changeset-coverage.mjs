// Every PR that changes what a package ships must say how that package is released.
// `changeset status` only checks that *some* changeset exists (an unrelated or empty one passes),
// and it fails the version PR itself. This checks coverage per package instead.
import parseChangesetFile from '@changesets/parse';

/** Paths inside a package that are not shipped and need no release. */
const NOT_SHIPPED = [/(^|\/)__tests__\//, /\.test\.[cm]?[jt]sx?$/, /(^|\/)vitest\.config\.[cm]?[jt]s$/, /(^|\/)CHANGELOG\.md$/];

/**
 * The package names a changeset file releases, parsed by the same parser `changeset version`
 * uses, so a file that passes here cannot fail the release PR (an unquoted "@scope/name: patch"
 * is invalid YAML; an unknown bump type is rejected). A `none` bump releases nothing, so it is
 * left out: it cannot cover a shipped change.
 * @param {string} text the .changeset/*.md contents
 * @returns {string[]}
 * @throws when changesets cannot parse the file
 */
export function parseChangeset(text) {
  return parseChangesetFile(text)
    .releases.filter((r) => r.type !== 'none')
    .map((r) => r.name);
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
 * @param {{
 *   changedFiles: string[],                      // paths changed between the base and HEAD
 *   packageDirs: Record<string, string>,         // "packages/payments-sumit" -> "@nehorai/payments-sumit"
 *   addedChangesets: Record<string, string[]>,   // added .changeset file -> package names it releases
 *   versionOnly: Set<string>,                    // packages whose package.json differs only in "version"
 * }} input
 * @returns {string[]} errors
 */
export function checkChangesetCoverage({ changedFiles, packageDirs, addedChangesets, versionOnly }) {
  const covered = new Set(Object.values(addedChangesets).flat());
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
  for (const [file, names] of Object.entries(addedChangesets)) {
    if (names.length === 0) errors.push(`${file} releases no package. Remove it or name the packages it releases.`);
    for (const n of names) {
      if (!Object.values(packageDirs).includes(n)) errors.push(`${file} names ${n}, which is not a package in this repo.`);
    }
  }
  return errors;
}
