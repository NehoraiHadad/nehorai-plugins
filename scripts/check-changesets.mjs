#!/usr/bin/env node
// CI: every package whose shipped files changed since the base branch has an added changeset.
//   node scripts/check-changesets.mjs [base-ref]        defaults to origin/main
import { git as gitRaw, packagesAt } from './lib/git-tree.mjs';
import { checkChangesetCoverage, isChangesetFile, packageDirsOf, parseChangeset, parseNameStatusZ } from './lib/changeset-coverage.mjs';

const base = process.argv[2] ?? 'origin/main';
if (base === '--help' || base === '-h') {
  console.log('usage: node scripts/check-changesets.mjs [base-ref] (default: origin/main)');
  process.exit(0);
}
const git = (...args) => gitRaw(args);
const mergeBase = git('merge-base', base, 'HEAD').trim();

const changes = parseNameStatusZ(git('diff', '--name-status', '--no-renames', '-z', mergeBase, 'HEAD'));

const packageDirs = packageDirsOf(packagesAt('HEAD'));

const addedChangesets = {};
const editedChangesets = {};
const parseErrors = [];
for (const { status, file } of changes) {
  if (status === 'D' || !isChangesetFile(file)) continue;
  // Every added or edited changeset must parse, or `changeset version` fails later; only added
  // ones count as covering this PR's changes.
  try {
    const names = parseChangeset(git('show', `HEAD:${file}`));
    (status === 'A' ? addedChangesets : editedChangesets)[file] = names;
  } catch (e) {
    parseErrors.push(`${file}: ${e.message.split('\n')[0]} Quote scoped names: "@nehorai/payments": patch`);
  }
}

const versionOnly = new Set();
for (const { status, file } of changes) {
  const m = /^(packages\/[^/]+)\/package\.json$/.exec(file);
  if (!m || status !== 'M') continue;
  const before = JSON.parse(git('show', `${mergeBase}:${file}`));
  const after = JSON.parse(git('show', `HEAD:${file}`));
  delete before.version;
  delete after.version;
  if (JSON.stringify(before) === JSON.stringify(after)) versionOnly.add(packageDirs[m[1]]);
}

const errors = [...parseErrors, ...checkChangesetCoverage({
  changedFiles: changes.map((c) => c.file),
  packageDirs,
  addedChangesets,
  editedChangesets,
  versionOnly,
})];
if (errors.length) {
  console.error('Changeset check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`Changeset check passed (${Object.keys(addedChangesets).length} added changeset(s)).`);
