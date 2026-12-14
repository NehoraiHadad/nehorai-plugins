#!/usr/bin/env node
// CI: every package whose shipped files changed since the base branch has an added changeset.
//   node scripts/check-changesets.mjs <base-ref>        e.g. origin/main
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkChangesetCoverage, parseChangeset } from './lib/changeset-coverage.mjs';

const base = process.argv[2];
if (!base) {
  console.error('usage: node scripts/check-changesets.mjs <base-ref>');
  process.exit(2);
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const mergeBase = git('merge-base', base, 'HEAD').trim();

const changes = git('diff', '--name-status', '--no-renames', mergeBase, 'HEAD')
  .split('\n')
  .filter(Boolean)
  .map((l) => {
    const [status, file] = l.split('\t');
    return { status, file };
  });

const packageDirs = {};
for (const d of fs.readdirSync('packages')) {
  const f = path.join('packages', d, 'package.json');
  if (fs.existsSync(f)) packageDirs[`packages/${d}`] = JSON.parse(fs.readFileSync(f, 'utf8')).name;
}

const addedChangesets = {};
for (const { status, file } of changes) {
  if (status === 'A' && /^\.changeset\/[^/]+\.md$/.test(file) && file !== '.changeset/README.md') {
    addedChangesets[file] = parseChangeset(fs.readFileSync(file, 'utf8'));
  }
}

const versionOnly = new Set();
for (const { status, file } of changes) {
  const m = /^(packages\/[^/]+)\/package\.json$/.exec(file);
  if (!m || status !== 'M') continue;
  const before = JSON.parse(git('show', `${mergeBase}:${file}`));
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete before.version;
  delete after.version;
  if (JSON.stringify(before) === JSON.stringify(after)) versionOnly.add(packageDirs[m[1]]);
}

const errors = checkChangesetCoverage({
  changedFiles: changes.map((c) => c.file),
  packageDirs,
  addedChangesets,
  versionOnly,
});
if (errors.length) {
  console.error('Changeset check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`Changeset check passed (${Object.keys(addedChangesets).length} added changeset(s)).`);
