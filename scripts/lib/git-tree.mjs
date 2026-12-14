// Read the repo as a commit has it, never from the working tree: a file edited, restored or
// switched while a script runs cannot change what the script checks.
import { execFileSync } from 'node:child_process';

/** `git` with paths printed verbatim (no octal quoting of non-ASCII names). */
export const git = (args, cwd) =>
  execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** File names directly under `dir` at `rev` (e.g. "packages", ".changeset"). */
export function listAt(rev, dir, cwd) {
  return git(['ls-tree', '--name-only', '-z', `${rev}:${dir}`], cwd).split('\0').filter(Boolean);
}

/** The text of `file` at `rev`, or undefined when the commit has no such file. */
export function showAt(rev, file, cwd) {
  try {
    return git(['show', `${rev}:${file}`], cwd);
  } catch {
    return undefined;
  }
}

/** Every packages/<dir>/package.json at `rev`, with its `dir`. */
export function packagesAt(rev, cwd) {
  const out = [];
  for (const d of listAt(rev, 'packages', cwd)) {
    const text = showAt(rev, `packages/${d}/package.json`, cwd);
    if (text !== undefined) out.push({ ...JSON.parse(text), dir: `packages/${d}` });
  }
  return out;
}
