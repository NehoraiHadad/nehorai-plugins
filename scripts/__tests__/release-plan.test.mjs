import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRelease } from '../lib/release-plan.mjs';

const pkg = (name, version, extra = {}) => ({ name, version, dir: `packages/${name}`, ...extra });
const HEAD = 'a'.repeat(40);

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

test('a version whose tag exists only locally (not on origin) is refused', () => {
  const f = base();
  f.remoteTags = {};
  assert.match(errorsOf(f), /@nehorai\/payments-sumit@0\.10\.0 is not published and origin has no such tag/);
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
