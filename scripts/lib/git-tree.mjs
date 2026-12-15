// Read the repo as a commit has it, never from the working tree: a file edited, restored or
// switched while a script runs cannot change what the script checks.
import { execFileSync } from 'node:child_process';

/** `git` with paths printed verbatim (no octal quoting of non-ASCII names). */
export const git = (args, cwd) =>
  execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Every file path under `dir` at `rev`, at any depth, from the repo root. */
export function filesUnder(rev, dir, cwd) {
  return git(['ls-tree', '-r', '--full-tree', '--name-only', '-z', rev, '--', dir], cwd).split('\0').filter(Boolean);
}

/** The text of `file` at `rev`. Throws when git cannot read it. */
export function showAt(rev, file, cwd) {
  return git(['show', `${rev}:${file}`], cwd);
}

/**
 * Every packages/<dir>/package.json at `rev`, with its `dir`. Any read failure throws.
 * --full-tree: paths are from the repo root whatever the current directory.
 */
export function packagesAt(rev, cwd) {
  return git(['ls-tree', '-r', '--full-tree', '--name-only', '-z', rev, '--', 'packages'], cwd)
    .split('\0')
    .filter((f) => /^packages\/[^/]+\/package\.json$/.test(f))
    .map((f) => ({ ...JSON.parse(showAt(rev, f, cwd)), dir: f.slice(0, -'/package.json'.length) }));
}
