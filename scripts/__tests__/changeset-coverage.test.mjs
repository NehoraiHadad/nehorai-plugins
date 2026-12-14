import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkChangesetCoverage, isChangesetFile, packageDirsOf, parseChangeset, parseNameStatusZ } from '../lib/changeset-coverage.mjs';

const packageDirs = {
  'packages/payments': '@nehorai/payments',
  'packages/payments-sumit': '@nehorai/payments-sumit',
  'packages/payments-paypal': '@nehorai/payments-paypal',
};
// Changesets given as package names are patch releases.
const releases = (names) => names.map((n) => (typeof n === 'string' ? { name: n, type: 'patch' } : n));
const check = (changedFiles, addedChangesets = {}, versionOnly = new Set()) =>
  checkChangesetCoverage({
    changedFiles,
    packageDirs,
    addedChangesets: Object.fromEntries(Object.entries(addedChangesets).map(([f, r]) => [f, releases(r)])),
    versionOnly,
  });

test('parseChangeset reads single- and double-quoted names', () => {
  const text = '---\n"@nehorai/payments-sumit": minor\n\'@nehorai/payments\': patch\n---\n\nText.\n';
  assert.deepEqual(parseChangeset(text), [
    { name: '@nehorai/payments-sumit', type: 'minor' },
    { name: '@nehorai/payments', type: 'patch' },
  ]);
  assert.deepEqual(parseChangeset('---\n---\n\nEmpty.\n'), []);
});

test('parseChangeset rejects what changesets itself cannot parse', () => {
  // "@" cannot start a plain YAML scalar: `changeset version` would fail on this file.
  assert.throws(() => parseChangeset('---\n@nehorai/payments: patch\n---\n\nText.\n'), /invalid YAML/);
  assert.throws(() => parseChangeset('---\n"@nehorai/payments": huge\n---\n\nText.\n'));
});

test('a "none" bump releases nothing, so it covers no change', () => {
  const none = { name: '@nehorai/payments', type: 'none' };
  assert.deepEqual(parseChangeset('---\n"@nehorai/payments": none\n---\n\nText.\n'), [none]);
  const errors = check(['packages/payments/src/index.ts'], { '.changeset/a.md': [none] });
  assert.match(errors.join('\n'), /@nehorai\/payments changed/);
  assert.match(errors.join('\n'), /a\.md releases no package/);
});

test('a "none" bump for a package that does not exist is still an error', () => {
  const errors = check(['packages/payments/src/index.ts'], {
    '.changeset/a.md': ['@nehorai/payments', { name: '@nehorai/payments-typo', type: 'none' }],
  });
  assert.deepEqual(errors, ['.changeset/a.md names @nehorai/payments-typo, which is not a released package in this repo.']);
});

test('an edited changeset must name existing packages too, but does not cover this PR', () => {
  const errors = checkChangesetCoverage({
    changedFiles: ['packages/payments/src/index.ts'],
    packageDirs,
    addedChangesets: {},
    editedChangesets: { '.changeset/old.md': [{ name: '@nehorai/payments', type: 'patch' }, { name: '@nehorai/typo', type: 'none' }] },
    versionOnly: new Set(),
  });
  assert.deepEqual(errors, [
    '@nehorai/payments changed (packages/payments/src/index.ts) but no changeset added in this PR releases it. Run `pnpm changeset`.',
    '.changeset/old.md names @nehorai/typo, which is not a released package in this repo.',
  ]);
});

test('parseNameStatusZ keeps non-ASCII and space paths verbatim', () => {
  const out = 'M\0packages/payments/src/ש ם.ts\0A\0.changeset/a.md\0D\0packages/payments/x.ts\0';
  assert.deepEqual(parseNameStatusZ(out), [
    { status: 'M', file: 'packages/payments/src/ש ם.ts' },
    { status: 'A', file: '.changeset/a.md' },
    { status: 'D', file: 'packages/payments/x.ts' },
  ]);
});

test('a changed package with a changeset for it passes', () => {
  assert.deepEqual(check(['packages/payments-sumit/src/x.ts'], { '.changeset/a.md': ['@nehorai/payments-sumit'] }), []);
});

test('a changeset for a different package does not cover a changed one', () => {
  const errors = check(['packages/payments-sumit/src/x.ts', 'packages/payments-paypal/src/y.ts'], {
    '.changeset/a.md': ['@nehorai/payments-paypal'],
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /@nehorai\/payments-sumit changed/);
});

test('an empty changeset covers nothing and is itself an error', () => {
  const errors = check(['packages/payments/src/index.ts'], { '.changeset/empty.md': [] });
  assert.equal(errors.length, 2);
});

test('tests, vitest config and changelogs need no changeset', () => {
  assert.deepEqual(
    check([
      'packages/payments-sumit/__tests__/x.test.ts',
      'packages/payments-sumit/src/y.test.ts',
      'packages/payments-sumit/vitest.config.ts',
      'packages/payments-sumit/CHANGELOG.md',
    ]),
    []
  );
});

test('the version PR (version-only package.json + changelog, changesets deleted) passes', () => {
  assert.deepEqual(
    check(['packages/payments-sumit/package.json', 'packages/payments-sumit/CHANGELOG.md', '.changeset/a.md'], {}, new Set(['@nehorai/payments-sumit'])),
    []
  );
});

test('a package.json change beyond the version needs a changeset', () => {
  assert.match(check(['packages/payments-sumit/package.json'])[0], /payments-sumit changed/);
});

test('a README shipped in the tarball needs a changeset', () => {
  assert.match(check(['packages/payments/README.md'])[0], /@nehorai\/payments changed/);
});

test('root files need no changeset', () => {
  assert.deepEqual(check(['RELEASING.md', '.github/workflows/ci.yml', 'scripts/release.mjs']), []);
});

test('a changeset naming an unknown package is an error', () => {
  assert.match(check([], { '.changeset/a.md': ['@nehorai/nope'] })[0], /not a released package in this repo/);
});

test('private packages are never released, so they need no changeset and cannot be named by one', () => {
  const dirs = packageDirsOf([
    { name: '@nehorai/payments', dir: 'packages/payments' },
    { name: '@nehorai/payments-conformance', dir: 'packages/payments-conformance', private: true },
  ]);
  assert.deepEqual(dirs, { 'packages/payments': '@nehorai/payments' });
  const errors = checkChangesetCoverage({
    changedFiles: ['packages/payments-conformance/src/index.ts'],
    packageDirs: dirs,
    addedChangesets: { '.changeset/a.md': [{ name: '@nehorai/payments-conformance', type: 'patch' }] },
    versionOnly: new Set(),
  });
  assert.deepEqual(errors, ['.changeset/a.md names @nehorai/payments-conformance, which is not a released package in this repo.']);
});

// `changeset version` reads only the files @changesets/read 1.1.0 keeps: a hidden file or a
// reserved name in .changeset/ would pass the coverage check and release nothing.
test('isChangesetFile mirrors the files @changesets/read reads', () => {
  // @changesets/read also reads .changeset/pre/ (prerelease mode), with the same basename filter.
  for (const f of ['.changeset/brave-cat.md', '.changeset/x.md', '.changeset/pre/x.md']) assert.equal(isChangesetFile(f), true, f);
  for (const f of [
    '.changeset/.hidden.md',
    '.changeset/README.md',
    '.changeset/readme.md',
    '.changeset/AGENTS.md',
    '.changeset/CLAUDE.md',
    '.changeset/GEMINI.md',
    '.changeset/config.json',
    '.changeset/sub/x.md',
    '.changeset/pre/README.md',
    '.changeset/pre/.x.md',
    '.changeset/pre/sub/x.md',
    '.changeset/pre.json',
    'docs/x.md',
  ]) {
    assert.equal(isChangesetFile(f), false, f);
  }
});
