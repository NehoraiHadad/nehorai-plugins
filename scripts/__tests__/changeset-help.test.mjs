import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('changeset help shows that the base is optional and names the default', () => {
  const help = execFileSync(process.execPath, ['scripts/check-changesets.mjs','--help'], {encoding:'utf8'});
  assert.match(help,/\[base-ref\].*origin\/main/);
});
