import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIRED_JOBS, checkPacked, planRelease } from '../lib/release-plan.mjs';
import { readTarballManifest } from '../lib/tarball.mjs';
import zlib from 'node:zlib';
import fs from 'node:fs';

const pkg = (name, version, extra = {}) => ({ name, version, dir: `packages/${name}`, ...extra });
const HEAD = 'a'.repeat(40);

const green = () => [
  { id: 1, event: 'push', head_branch: 'main', head_sha: HEAD, jobs: REQUIRED_JOBS.map((name) => ({ name, status: 'completed', conclusion: 'success' })) },
];

const base = () => ({
  packages: [
    pkg('@nehorai/payments', '0.3.0'),
    pkg('@nehorai/payments-sumit', '0.10.0', { peerDependencies: { '@nehorai/payments': 'workspace:^' } }),
  ],
  registry: {
    '@nehorai/payments': { versions: ['0.3.0'], latestPeers: {} },
    '@nehorai/payments-sumit': { versions: ['0.9.0'], latestPeers: {} },
  },
  remoteTags: { '@nehorai/payments-sumit@0.10.0': HEAD },
  porcelain: '',
  branch: 'main',
  head: HEAD,
  originMain: HEAD,
  pendingChangesets: [],
  ciRuns: green(),
});

const errorsOf = (f) => planRelease(f).errors.join('\n');

test('a clean main with tags on origin at HEAD publishes only the unpublished versions', () => {
  const { errors, toPublish } = planRelease(base());
  assert.deepEqual(errors, []);
  assert.deepEqual(toPublish.map((p) => p.name), ['@nehorai/payments-sumit']);
});

test('uncommitted or untracked files are refused', () => {
  const f = base();
  f.porcelain = '?? packages/payments-sumit/README.md';
  assert.match(errorsOf(f), /uncommitted or untracked/);
});

test('a branch other than main is refused', () => {
  const f = base();
  f.branch = 'fix/paypal-get-subscription-status';
  assert.match(errorsOf(f), /only from main/);
});

test('a commit whose CI did not pass is refused, whichever job it is', () => {
  for (const i of REQUIRED_JOBS.keys()) {
    for (const [change, words] of [
      [{ conclusion: 'failure' }, /is failure, not success/],
      [{ conclusion: 'cancelled' }, /is cancelled/],
      [{ conclusion: 'skipped' }, /is skipped/],
      [{ status: 'in_progress', conclusion: null }, /is in_progress/],
      [{ name: 'other' }, /has no job/],
    ]) {
      const f = base();
      Object.assign(f.ciRuns[0].jobs[i], change);
      assert.match(errorsOf(f), words);
      assert.ok(errorsOf(f).includes(`"${REQUIRED_JOBS[i]}"`));
    }
  }
});

test('only a push run on main at the released commit counts as CI', () => {
  // A pull-request run is listed under the branch's commit, but tested a temporary merge commit.
  for (const change of [{ event: 'pull_request' }, { head_branch: 'fix/x' }, { head_sha: 'b'.repeat(40) }]) {
    const f = base();
    Object.assign(f.ciRuns[0], change);
    assert.match(errorsOf(f), /CI has not run on main at aaaaaaa/);
  }
  const f = base();
  f.ciRuns = [];
  assert.match(errorsOf(f), /CI has not run/);
});

test('one failed run refuses even next to a passed run of the same commit', () => {
  const f = base();
  f.ciRuns.push(...green());
  f.ciRuns[1].jobs[0].conclusion = 'failure';
  assert.match(errorsOf(f), /"check" on aaaaaaa \(run 1\) is failure/);
});

test('the required jobs are the jobs of the CI workflow', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const jobs = [...yml.slice(yml.indexOf('\njobs:')).matchAll(/^  ([\w-]+):\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(jobs, REQUIRED_JOBS);
});

test('HEAD that is not origin/main is refused', () => {
  const f = base();
  f.originMain = 'b'.repeat(40);
  assert.match(errorsOf(f), /not origin\/main/);
});

test('pending changesets are refused', () => {
  const f = base();
  f.pendingChangesets = ['brave-cats.md'];
  assert.match(errorsOf(f), /Unreleased changesets/);
});

test('an untagged version is not an error: the tag is pushed only after everything passed', () => {
  const f = base();
  f.remoteTags = {};
  const { errors, tagsToPush } = planRelease(f);
  assert.deepEqual(errors, []);
  assert.deepEqual(tagsToPush, ['@nehorai/payments-sumit@0.10.0']);
});

test('a version already tagged on origin at HEAD needs no tag push', () => {
  assert.deepEqual(planRelease(base()).tagsToPush, []);
});

test('a tag on origin that points at another commit is refused', () => {
  const f = base();
  f.remoteTags = { '@nehorai/payments-sumit@0.10.0': 'c'.repeat(40) };
  assert.match(errorsOf(f), /points at ccccccc, not at HEAD/);
});

test('private packages are never published', () => {
  const f = base();
  f.packages.push(pkg('nehorai-plugins', '0.0.0', { private: true }));
  assert.deepEqual(planRelease(f).toPublish.map((p) => p.name), ['@nehorai/payments-sumit']);
});

// The matched set: one core per app.
const coreRelease = (registryPeers) => {
  const f = base();
  f.packages[0].version = '0.4.0';
  f.packages[1].version = '0.9.0'; // already published, not in this release
  f.registry['@nehorai/payments-sumit'] = { versions: ['0.9.0'], latestPeers: registryPeers };
  f.remoteTags = { '@nehorai/payments@0.4.0': HEAD };
  return f;
};

test('a core minor outside the published adapter peer range is refused unless the adapter is released too', () => {
  assert.match(errorsOf(coreRelease({ '@nehorai/payments': '^0.3.0' })), /published @nehorai\/payments-sumit accepts @nehorai\/payments@\^0\.3\.0 only/);
});

test('a core patch inside the published adapter peer range needs no adapter release', () => {
  const f = coreRelease({ '@nehorai/payments': '^0.3.0' });
  f.packages[0].version = '0.3.1';
  f.remoteTags = { '@nehorai/payments@0.3.1': HEAD };
  assert.deepEqual(planRelease(f).errors, []);
});

test('a published adapter that still has the core as a dependency (not a peer) must be released with a new core', () => {
  assert.match(errorsOf(coreRelease({})), /does not take @nehorai\/payments as a peer/);
});

test('releasing the core and the adapter together passes', () => {
  const f = coreRelease({ '@nehorai/payments': '^0.3.0' });
  f.packages[1].version = '0.10.0';
  f.remoteTags = { '@nehorai/payments@0.4.0': HEAD, '@nehorai/payments-sumit@0.10.0': HEAD };
  assert.deepEqual(planRelease(f).errors, []);
});

// checkPacked takes what each tarball file in ./release says about itself (its own
// package/package.json), not what the packer reported.
const tgz = (file, name, version) => ({ file, name, version });

test('checkPacked accepts exactly the planned name@version tarballs', () => {
  const plan = [pkg('@nehorai/payments', '0.3.1'), pkg('@nehorai/payments-sumit', '0.10.0')];
  const files = [tgz('nehorai-payments-0.3.1.tgz', '@nehorai/payments', '0.3.1'), tgz('nehorai-payments-sumit-0.10.0.tgz', '@nehorai/payments-sumit', '0.10.0')];
  assert.deepEqual(checkPacked(plan, files), []);
});

test('checkPacked refuses a tarball whose version differs from the plan', () => {
  const errors = checkPacked([pkg('@nehorai/payments', '0.3.1')], [tgz('x.tgz', '@nehorai/payments', '0.3.0')]);
  assert.match(errors.join('\n'), /@nehorai\/payments@0\.3\.1 was planned, but the tarball is @nehorai\/payments@0\.3\.0/);
});

test('checkPacked refuses a missing, an extra or a duplicated tarball', () => {
  const plan = [pkg('@nehorai/payments', '0.3.1'), pkg('@nehorai/payments-sumit', '0.10.0')];
  assert.match(checkPacked(plan, [tgz('a.tgz', '@nehorai/payments', '0.3.1')]).join('\n'), /payments-sumit@0\.10\.0 was planned but no tarball/);
  const extra = [tgz('a.tgz', '@nehorai/payments', '0.3.1'), tgz('b.tgz', '@nehorai/payments-sumit', '0.10.0'), tgz('c.tgz', '@nehorai/payments-il', '0.2.0')];
  assert.match(checkPacked(plan, extra).join('\n'), /payments-il@0\.2\.0 was packed but not planned/);
  const dup = [tgz('a.tgz', '@nehorai/payments', '0.3.1'), tgz('b.tgz', '@nehorai/payments', '0.3.1'), tgz('c.tgz', '@nehorai/payments-sumit', '0.10.0')];
  assert.match(checkPacked(plan, dup).join('\n'), /@nehorai\/payments is in 2 tarballs/);
});

/** A ustar archive, gzipped. Each entry: [name, text, typeflag]; "x" is a PAX header. */
function makeTgz(entries) {
  const blocks = [];
  for (const [name, text, type = '0'] of entries) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write(type, 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/** A PAX record "<len> path=<value>\n", where len counts the whole record. */
function paxPath(value) {
  const rest = ` path=${value}\n`;
  let len = rest.length + 1;
  while (String(len).length + rest.length !== len) len++;
  return `${len}${rest}`;
}

const manifest = (version) => JSON.stringify({ name: '@nehorai/payments', version });

test('readTarballManifest reads package/package.json out of a .tgz', async () => {
  const buf = makeTgz([['package/README.md', 'hi'], ['package/package.json', manifest('0.3.1')]]);
  assert.equal(JSON.parse(await readTarballManifest(buf)).version, '0.3.1');
});

test('readTarballManifest uses the effective (PAX) path, as npm does', async () => {
  const buf = makeTgz([['PaxHeader', paxPath('package/package.json'), 'x'], ['package/decoy.json', manifest('1.2.3')]]);
  assert.equal(JSON.parse(await readTarballManifest(buf)).version, '1.2.3');
});

test('readTarballManifest refuses two manifests, whatever the first one says', async () => {
  const buf = makeTgz([
    ['package/package.json', manifest('7.7.2')],
    ['PaxHeader', paxPath('package/package.json'), 'x'],
    ['package/other.json', manifest('1.2.3')],
  ]);
  await assert.rejects(readTarballManifest(buf), /"package\/package.json" is listed twice/);
});

test('readTarballManifest refuses an archive without a manifest, and a corrupt one', async () => {
  await assert.rejects(readTarballManifest(makeTgz([['package/README.md', 'hi']])), /found 0/);
  await assert.rejects(readTarballManifest(Buffer.from('not a tarball')));
});

// npm (pacote) extracts with strip: 1 and reads package.json from the result, so any entry whose
// path is not canonical under package/ could land on the manifest. Only canonical paths pass.
test('readTarballManifest refuses any entry whose path is not canonical under package/', async () => {
  for (const bad of ['package/./package.json', 'other/package.json', 'package//package.json', 'package/../package.json', './package/package.json', 'package', '/package/x']) {
    const buf = makeTgz([['package/package.json', manifest('1.0.0')], [bad, manifest('2.0.0')]]);
    await assert.rejects(readTarballManifest(buf), /not canonical/, bad);
  }
});

// Windows and macOS file systems fold case, and Windows drops a trailing dot or space: two entries
// that land on one file there are refused, whatever their bytes.
test('readTarballManifest refuses entries that collide on a case-folding file system', async () => {
  for (const twin of ['package/Package.json', 'package/PACKAGE.JSON', 'package/package.json.', 'package/package.json ']) {
    const buf = makeTgz([['package/package.json', manifest('1.0.0')], [twin, manifest('2.0.0')]]);
    await assert.rejects(readTarballManifest(buf), /collide/, twin);
  }
  const ok = makeTgz([['package/package.json', manifest('1.0.0')], ['package/README.md', 'r'], ['package/readme.txt', 'r']]);
  assert.match(await readTarballManifest(ok), /1\.0\.0/);
});

// macOS file systems do not distinguish Unicode normalization forms: "é" as one code point (NFC)
// and as "e" plus a combining accent (NFD) name one file there.
test('readTarballManifest refuses entries that differ only in Unicode normalization', async () => {
  const nfc = 'package/caf\u00e9.js';
  const nfd = 'package/cafe\u0301.js';
  const buf = makeTgz([['package/package.json', manifest('1.0.0')], [nfc, 'a'], [nfd, 'b']]);
  await assert.rejects(readTarballManifest(buf), /collide/);
});

// A name cannot be a file and a directory at once: unpacking one would fail or replace the other.
test('readTarballManifest refuses a file whose path is also a directory, in either order', async () => {
  const m = ['package/package.json', manifest('1.0.0')];
  for (const entries of [
    [m, ['package/dist', 'x'], ['package/dist/foo.js', 'y']],
    [m, ['package/dist/foo.js', 'y'], ['package/dist', 'x']],
    [m, ['package/DIST', 'x'], ['package/dist/foo.js', 'y']],
    [['package/package.json/x.js', 'y'], m],
    // a file that is an ancestor further up than the parent
    [m, ['package/dist', 'x'], ['package/dist/a/b.js', 'y']],
    [m, ['package/dist/a/b.js', 'y'], ['package/dist', 'x']],
    // a file whose name folds to a directory of another entry
    [m, ['package/\u1e9e', 'x'], ['package/ss/sub.js', 'y']],
  ]) {
    await assert.rejects(readTarballManifest(makeTgz(entries)), /both a file and a directory/, JSON.stringify(entries.map((e) => e[0])));
  }
  assert.match(await readTarballManifest(makeTgz([m, ['package/dist/a.js', 'a'], ['package/dist/b.js', 'b']])), /1\.0\.0/);
});

// Case folding beyond ASCII: final and medial sigma, and other characters whose cases do not
// round-trip one to one, fold to one name.
test('readTarballManifest refuses names equal under full Unicode case folding', async () => {
  for (const [a, b] of [
    ['package/\u03c3.js', 'package/\u03c2.js'],
    ['package/\u03a3.js', 'package/\u03c2.js'],
    // capital sharp s, sharp s and "ss" fold to one name
    ['package/\u1e9e.js', 'package/\u00df.js'],
    ['package/\u1e9e.js', 'package/ss.js'],
    ['package/\u00df.js', 'package/SS.js'],
    // the ligature "ﬀ" folds to "ff"
    ['package/\ufb00.js', 'package/ff.js'],
  ]) {
    const buf = makeTgz([['package/package.json', manifest('1.0.0')], [a, 'a'], [b, 'b']]);
    await assert.rejects(readTarballManifest(buf), /collide/, a + ' ' + b);
  }
});

// Unpacking the same path twice keeps the last bytes: an archive that lists any file twice says
// two things about it, so it is refused, not only when the file is the manifest.
test('readTarballManifest refuses any path listed twice', async () => {
  const buf = makeTgz([['package/package.json', manifest('1.0.0')], ['package/index.js', 'a'], ['package/index.js', 'b']]);
  await assert.rejects(readTarballManifest(buf), /listed twice/);
});
