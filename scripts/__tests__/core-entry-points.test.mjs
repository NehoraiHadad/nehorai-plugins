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
