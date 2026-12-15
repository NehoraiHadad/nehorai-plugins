import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Published sourcemaps embed the sources. A CRLF file in the index made npm tarballs differ
// from a build of main, depending on the publisher's checkout. Every text file is LF in git.
test('no tracked text file is stored with CRLF or mixed line endings', () => {
  const out = execFileSync('git', ['ls-files', '--eol'], { encoding: 'utf8' });
  const bad = out
    .split('\n')
    .filter((l) => /^i\/(crlf|mixed)\b/.test(l))
    .map((l) => l.split('\t').pop());
  assert.deepEqual(bad, []);
});

test('.gitattributes forces LF for text files', () => {
  const out = execFileSync('git', ['check-attr', 'eol', '--', 'packages/payments/src/index.ts'], { encoding: 'utf8' });
  assert.match(out, /eol: lf/);
});
