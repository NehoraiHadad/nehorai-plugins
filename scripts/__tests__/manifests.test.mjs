import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// An app must resolve exactly one @nehorai/payments. When adapters list the core under
// "dependencies", each adapter brings its own copy (story-creator had 0.1.0, 0.2.0 and 0.3.0),
// and module-level registries split between the copies.
const CORE = '@nehorai/payments';
const pkgs = fs
  .readdirSync('packages')
  .filter((d) => fs.existsSync(path.join('packages', d, 'package.json')))
  .map((d) => ({ dir: d, m: JSON.parse(fs.readFileSync(path.join('packages', d, 'package.json'), 'utf8')) }));

const sources = (dir) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? sources(path.join(dir, e.name)) : /\.[cm]?tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []
      )
    : [];
// Any import of the core or one of its subpaths ('@nehorai/payments', '@nehorai/payments/types', ...).
const importsCore = (dir) =>
  sources(path.join('packages', dir, 'src')).some((f) => /from\s+['"]@nehorai\/payments(\/[^'"]*)?['"]/.test(fs.readFileSync(f, 'utf8')));

// Adapters are found by what they import, not by what they declare, so an undeclared one is caught.
const adapters = pkgs.filter(({ m, dir }) => m.name !== CORE && importsCore(dir));

test('the adapters of the core are found by their imports', () => {
  assert.deepEqual(
    adapters.map((p) => p.m.name).sort(),
    ['@nehorai/payments-conformance', '@nehorai/payments-drizzle', '@nehorai/payments-firestore', '@nehorai/payments-il', '@nehorai/payments-nextjs', '@nehorai/payments-paypal', '@nehorai/payments-postgres', '@nehorai/payments-stripe', '@nehorai/payments-sumit']
  );
});

for (const { dir, m } of adapters) {
  test(`${m.name} takes the core as a peer, never as its own dependency`, () => {
    assert.equal(m.dependencies?.[CORE], undefined, `${dir}: remove ${CORE} from "dependencies"`);
    assert.equal(m.peerDependencies?.[CORE], 'workspace:^', `${dir}: peerDependencies["${CORE}"] must be "workspace:^"`);
    assert.equal(m.devDependencies?.[CORE], 'workspace:*', `${dir}: build against the workspace core`);
  });
}

test('every internal @nehorai range uses the workspace protocol', () => {
  const bad = [];
  for (const { dir, m } of pkgs) {
    for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
      for (const [name, range] of Object.entries(m[field] ?? {})) {
        if (name.startsWith('@nehorai/') && !range.startsWith('workspace:')) bad.push(`${dir} ${field} ${name}@${range}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
