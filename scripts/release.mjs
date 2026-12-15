#!/usr/bin/env node
// Prepare a release. Never publishes and never reads npm credentials.
//
//   pnpm release:check   verify only
//   pnpm release         verify, then build, test and pack in a fresh worktree of HEAD into ./release,
//                        and print the owner's `npm stage publish` commands
//
// Every fact is read from the verified commit (manifests and changesets through `git show`), and
// the tarballs are built from a fresh `git worktree` of it, never from this checkout: nothing
// untracked, ignored, locally modified or CRLF-converted can enter them, and editing or switching
// branches while it runs changes nothing. Each tarball's name@version is checked against the plan.
// It creates no tag: it prints the tag push for the owner to run after everything passed.
// See RELEASING.md.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { filesUnder, git as gitRaw, packagesAt } from './lib/git-tree.mjs';
import { checkPacked, planRelease, tagFor } from './lib/release-plan.mjs';
import { isChangesetFile } from './lib/changeset-coverage.mjs';
import { readTarballManifest } from './lib/tarball.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = 'npx -y npm@11.21.3';
const checkOnly = process.argv.includes('--check');

// pnpm sets npm_execpath to its own entry script; running it through node needs no shell, so
// no path is ever re-split by cmd.exe or sh.
const pnpmEntry = process.env.npm_execpath;
if (!pnpmEntry || !/pnpm/i.test(path.basename(pnpmEntry))) {
  console.error('Run this through pnpm: `pnpm release` or `pnpm release:check`.');
  process.exit(2);
}
const pnpm = (args, opts = {}) =>
  spawnSync(process.execPath, [pnpmEntry, ...args], { cwd: root, encoding: 'utf8', ...opts });
const git = (args, cwd = root) => gitRaw(args, cwd).trim();

/** Registry facts through `pnpm view`. A 404 means "never published"; any other failure aborts. */
function registryEntry(name) {
  const r = pnpm(['view', name, 'versions', '--json']);
  if (r.status !== 0) {
    let code;
    try {
      code = JSON.parse(r.stdout).error?.code;
    } catch {
      code = undefined;
    }
    if (code === 'ERR_PNPM_FETCH_404') return { versions: [], latestPeers: null };
    throw new Error(`pnpm view ${name} failed without a definite answer:\n${r.stderr || r.stdout}`);
  }
  const parsed = JSON.parse(r.stdout);
  const versions = Array.isArray(parsed) ? parsed : [parsed];
  const latest = semver.rsort([...versions])[0];
  const p = pnpm(['view', `${name}@${latest}`, 'peerDependencies', '--json']);
  if (p.status !== 0) throw new Error(`pnpm view ${name}@${latest} peerDependencies failed:\n${p.stderr || p.stdout}`);
  return { versions, latestPeers: p.stdout.trim() ? JSON.parse(p.stdout) : {} };
}

/** Tags as origin has them: name -> commit sha (annotated tags resolve to their commit). */
function remoteTags() {
  const tags = {};
  for (const line of git(['ls-remote', '--tags', 'origin']).split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t');
    const peeled = ref.endsWith('^{}');
    const name = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '');
    if (peeled || !(name in tags)) tags[name] = sha;
  }
  return tags;
}

/** The push runs of ci.yml on main at a commit, with their jobs, through the owner's `gh`. Any failure to read them aborts. */
function ciRuns(sha) {
  const slug = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(git(['remote', 'get-url', 'origin']))?.[1];
  if (!slug) throw new Error('origin is not a GitHub repository; CI cannot be checked.');
  const list = (path, key) => {
    const r = spawnSync('gh', ['api', `repos/${slug}/actions/${path}&per_page=100`], { cwd: root, encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new Error(`Reading CI through \`gh\` failed (installed and logged in?):\n${r.error?.message ?? r.stderr}`);
    const body = JSON.parse(r.stdout);
    if (!Array.isArray(body[key]) || body[key].length !== body.total_count) throw new Error(`GitHub did not list all ${key} of the commit; refusing.`);
    return body[key];
  };
  return list(`workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}`, 'workflow_runs').map(({ id, event, head_branch, head_sha }) => ({
    id,
    event,
    head_branch,
    head_sha,
    jobs: list(`runs/${id}/jobs?filter=latest`, 'jobs').map(({ name, status, conclusion }) => ({ name, status, conclusion })),
  }));
}

git(['fetch', 'origin', 'main']);
const head = git(['rev-parse', 'HEAD']);
const packages = packagesAt(head, root);
const registry = {};
for (const p of packages.filter((p) => !p.private)) registry[p.name] = registryEntry(p.name);

const { errors, toPublish, tagsToPush } = planRelease({
  packages,
  registry,
  remoteTags: remoteTags(),
  porcelain: git(['status', '--porcelain', '--untracked-files=all']),
  branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
  head,
  originMain: git(['rev-parse', 'origin/main']),
  ciRuns: ciRuns(head),
  // As @changesets/read: .changeset/ and .changeset/pre/ (prerelease mode).
  pendingChangesets: filesUnder(head, '.changeset', root).filter(isChangesetFile),
});

if (errors.length) {
  console.error('Release refused:\n- ' + errors.join('\n- '));
  process.exit(1);
}
if (toPublish.length === 0) {
  console.log('Every package version on main is already on npm. Nothing to release.');
  process.exit(0);
}
console.log(`Release of ${head.slice(0, 7)}:\n` + toPublish.map((p) => `  ${tagFor(p)}`).join('\n'));
if (checkOnly) process.exit(0);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nehorai-release-'));
const outDir = path.join(root, 'release');
let packed = null;
try {
  git(['worktree', 'add', '--detach', work, head]);
  for (const args of [['install', '--frozen-lockfile'], ['-r', 'build'], ['-r', 'typecheck'], ['-r', 'test'], ['test:scripts']]) {
    const r = pnpm(args, { cwd: work, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`pnpm ${args.join(' ')} failed; nothing was packed.`);
  }
  if (git(['status', '--porcelain', '--untracked-files=all'], work) !== '') {
    throw new Error('The build changed or created tracked-path files in the release worktree; refusing.');
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir);
  for (const p of toPublish) {
    // pnpm pack rewrites workspace: ranges into real versions; npm would publish them verbatim.
    const r = pnpm(['--filter', p.name, 'pack', '--pack-destination', outDir], { cwd: work, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`pnpm pack ${p.name} failed.`);
  }
  // Check what is on disk, not what the packer reported: every file in ./release, by the
  // package.json inside it.
  const results = [];
  for (const file of fs.readdirSync(outDir).sort()) {
    if (!file.endsWith('.tgz')) throw new Error(`Unexpected file in ./release: ${file}`);
    const { name, version } = JSON.parse(await readTarballManifest(fs.readFileSync(path.join(outDir, file))));
    results.push({ file, name, version });
  }
  const mismatches = checkPacked(toPublish, results);
  if (mismatches.length) throw new Error('The tarballs are not the planned versions:\n- ' + mismatches.join('\n- '));
  packed = results;
} catch (e) {
  console.error(e.message);
} finally {
  spawnSync('git', ['worktree', 'remove', '--force', work], { cwd: root });
  // After a failed step, another package's tests may still hold files there (Windows).
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (e) {
    console.error(`Left the release worktree behind (${e.code}): ${work}`);
  }
}
if (!packed) process.exit(1);

console.log('\nEverything passed. Owner, in this order:\n');
if (tagsToPush.length) {
  console.log('# 1. Tag the released commit on origin (no local tag needed). --atomic: all tags or none.');
  console.log('#    If this push fails, stop: do not stage anything.');
  console.log(`git push --atomic origin ${tagsToPush.map((t) => `${head}:refs/tags/${t}`).join(' ')}\n`);
}
console.log(`# ${tagsToPush.length ? 2 : 1}. Stage each tarball, then approve each stage id with your 2FA:`);
for (const t of packed) console.log(`${NPM} stage publish ./release/${t.file} --access public`);
console.log(`${NPM} stage approve <stage-id>   # once per stage id printed above`);
