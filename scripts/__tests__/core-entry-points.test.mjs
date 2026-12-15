import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// One installed core is not enough if each subpath entry bundles its own copy of the shared
// modules: a verifier registered through '@nehorai/payments' was invisible to
// '@nehorai/payments/utils', and services created through the root were missing from
// '@nehorai/payments/factory'. Every entry must share one instance of module state.
const dist = 'packages/payments/dist';
const require = createRequire(import.meta.url);
const esm = (p) => import(pathToFileURL(`${dist}/${p}`).href);
const cjs = (p) => require(`../../${dist}/${p}`);

test('the core is built', () => {
  assert.ok(fs.existsSync(`${dist}/index.js`), 'run `pnpm -r build` first');
});

const verifierIsShared = (root, utils) => {
  root.registerSignatureVerifier('sumit', () => ({ valid: true }));
  const r = utils.verifyWebhookSignature({ provider: 'sumit', payload: '{}', signature: 'not-hmac', secret: 's' });
  assert.equal(r.valid, true, 'a verifier registered through the root entry is not seen through /utils');
};

test('ESM: /utils sees a verifier registered through the root', async () => {
  verifierIsShared(await esm('index.js'), await esm('utils/index.js'));
});

test('CJS: /utils sees a verifier registered through the root', () => {
  verifierIsShared(cjs('index.cjs'), cjs('utils/index.cjs'));
});

const servicesAreShared = (root, factory) => {
  root.resetPaymentServices();
  const created = root.getPaymentServices({ providers: new Map([['sumit', { provider: 'sumit' }]]) });
  assert.equal(factory.getPaymentServices(), created, 'services created through the root are not seen through /factory');
  root.resetPaymentServices();
};

test('ESM: /factory sees the services singleton created through the root', async () => {
  servicesAreShared(await esm('index.js'), await esm('factory.js'));
});

test('CJS: /factory sees the services singleton created through the root', () => {
  servicesAreShared(cjs('index.cjs'), cjs('factory.cjs'));
});

// An app can load both builds: its own code imports the ESM build while a CommonJS dependency
// (or a tool) requires the CJS build. Each build is a separate module instance, so state kept in
// module scope would split in two (Node's "dual package hazard"). The state must be shared.
test('ESM and CJS: a verifier registered through ESM is seen through CJS, and back', async () => {
  const e = await esm('index.js');
  const c = cjs('index.cjs');
  e.registerSignatureVerifier('paypal', () => ({ valid: true }));
  assert.equal(c.getSignatureVerifier('paypal')?.('', '', '', 0).valid, true, 'CJS does not see an ESM registration');
  c.registerSignatureVerifier('stripe', () => ({ valid: true }));
  assert.equal(e.getSignatureVerifier('stripe')?.('', '', '', 0).valid, true, 'ESM does not see a CJS registration');
});

test('ESM and CJS: one services singleton', async () => {
  const e = await esm('index.js');
  const c = cjs('factory.cjs');
  e.resetPaymentServices();
  const created = e.getPaymentServices({ providers: new Map([['sumit', { provider: 'sumit' }]]) });
  assert.equal(c.getPaymentServices(), created, 'CJS does not see the services singleton created through ESM');
  c.resetPaymentServices();
  assert.throws(() => e.getPaymentServices(), /not initialized/, 'a CJS reset is not seen through ESM');
});

test('ESM and CJS: a circuit opened through one build reads as open through the other', async () => {
  const e = await esm('index.js');
  const c = cjs('index.cjs');
  // The storage is shared (one object), but each build has its own class: the synchronous check
  // must not depend on the storage being an instance of this build's class.
  const store = e.getInMemoryStorage();
  await new e.CircuitBreaker({ storage: store, config: { failureThreshold: 1 } }).recordFailure('paypal');
  assert.equal(new e.CircuitBreaker({ storage: store }).isOpen('paypal'), true);
  assert.equal(new c.CircuitBreaker({ storage: store }).isOpen('paypal'), true, 'a CJS breaker does not see the ESM storage as in-memory');
  e.resetInMemoryStorage();
});
