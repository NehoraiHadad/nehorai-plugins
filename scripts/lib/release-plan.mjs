// Pure release-planning rules, free of I/O so they can be tested.
// scripts/release.mjs gathers the facts (git, the npm registry, manifests) and calls planRelease().
import semver from 'semver';

/**
 * @typedef {{ name: string, version: string, private?: boolean, dir: string,
 *             peerDependencies?: Record<string, string> }} WorkspacePackage
 * @typedef {{ versions: string[], latestPeers: Record<string, string> | null }} RegistryEntry
 *   versions: every published version ([] when the package was never published);
 *   latestPeers: peerDependencies of the highest published version (null when none).
 * @typedef {{ id: number, event: string, head_branch: string, head_sha: string,
 *             jobs: { name: string, status: string, conclusion: string | null }[] }} CiRun
 * @typedef {{
 *   packages: WorkspacePackage[],
 *   registry: Record<string, RegistryEntry>,
 *   remoteTags: Record<string, string>,   // tag name -> commit sha, as origin has them
 *   porcelain: string,                    // `git status --porcelain --untracked-files=all`
 *   branch: string,
 *   head: string,
 *   originMain: string,
 *   pendingChangesets: string[],
 *   ciRuns: CiRun[],                      // the push runs of ci.yml on main at `head`
 * }} ReleaseFacts
 */

/** The jobs of .github/workflows/ci.yml. Each must have passed on the commit being released. */
export const REQUIRED_JOBS = ['check', 'postgres', 'firestore-emulator'];

export const tagFor = (pkg) => `${pkg.name}@${pkg.version}`;

/**
 * What may be published from this checkout, and every reason to refuse.
 * A release is cut only from a clean `main` equal to `origin/main`, after `changeset version`
 * was merged. A version tag that origin already has must point at that commit; a missing one is
 * returned in `tagsToPush`, and the owner pushes it only after every check, build and test passed,
 * so a refused release leaves no tag behind.
 *
 * @param {ReleaseFacts} facts
 * @returns {{ errors: string[], toPublish: WorkspacePackage[], tagsToPush: string[] }}
 */
export function planRelease(facts) {
  const errors = [];

  if (facts.porcelain.trim() !== '') {
    errors.push('The checkout has uncommitted or untracked files. Release from a clean main.');
  }
  if (facts.branch !== 'main') {
    errors.push(`Releases are cut only from main; the current branch is "${facts.branch}".`);
  }
  if (facts.head !== facts.originMain) {
    errors.push('HEAD is not origin/main. Run `git pull --ff-only` on a clean main first.');
  }
  if (facts.pendingChangesets.length > 0) {
    errors.push(
      `Unreleased changesets exist (${facts.pendingChangesets.join(', ')}). ` +
        'Run `pnpm changeset version` in a PR and merge it before releasing.'
    );
  }

  errors.push(...checkCi(facts.head, facts.ciRuns));

  const isPublished = (p) => (facts.registry[p.name]?.versions ?? []).includes(p.version);
  const toPublish = facts.packages.filter((p) => !p.private && !isPublished(p));

  const tagsToPush = [];
  for (const pkg of toPublish) {
    const sha = facts.remoteTags[tagFor(pkg)];
    if (sha === undefined) {
      tagsToPush.push(tagFor(pkg));
    } else if (sha !== facts.head) {
      errors.push(`Tag ${tagFor(pkg)} on origin points at ${sha.slice(0, 7)}, not at HEAD ${facts.head.slice(0, 7)}.`);
    }
  }

  errors.push(...checkMatchedSet(facts.packages, toPublish, facts.registry));
  return { errors, toPublish, tagsToPush };
}

/**
 * CI must have passed on the very commit being released: the owner's machine alone does not prove
 * it (another time zone and a slower clock hid two failures from it on 2026-12-15).
 * Only a push run on main counts. A pull-request run is recorded under the branch's commit too, but
 * it checked out a temporary merge commit, not that one.
 *
 * @param {string} head
 * @param {CiRun[]} ciRuns
 * @returns {string[]}
 */
export function checkCi(head, ciRuns) {
  const at = head.slice(0, 7);
  const runs = ciRuns.filter((r) => r.event === 'push' && r.head_branch === 'main' && r.head_sha === head);
  if (runs.length === 0) return [`CI has not run on main at ${at}. Wait for it to pass.`];
  const errors = [];
  for (const run of runs) {
    for (const name of REQUIRED_JOBS) {
      const jobs = run.jobs.filter((j) => j.name === name);
      const bad = jobs.find((j) => j.status !== 'completed' || j.conclusion !== 'success');
      if (jobs.length === 0) errors.push(`CI run ${run.id} on ${at} has no job "${name}" yet.`);
      else if (bad) errors.push(`CI job "${name}" on ${at} (run ${run.id}) is ${bad.status === 'completed' ? bad.conclusion : bad.status}, not success.`);
    }
  }
  return errors;
}

/**
 * The tarballs must be exactly the planned versions: one per planned package, nothing missing,
 * nothing extra, no version that differs from the one checked against the registry and tags.
 *
 * @param {WorkspacePackage[]} toPublish
 * @param {{ file: string, name: string, version: string }[]} tarballs  every .tgz in ./release,
 *   with the name and version from its own package/package.json
 * @returns {string[]}
 */
export function checkPacked(toPublish, tarballs) {
  const errors = [];
  for (const p of toPublish) {
    const same = tarballs.filter((t) => t.name === p.name);
    if (same.length === 0) errors.push(`${tagFor(p)} was planned but no tarball of it was packed.`);
    if (same.length > 1) errors.push(`${p.name} is in ${same.length} tarballs (${same.map((t) => t.file).join(', ')}).`);
    for (const t of same) {
      if (t.version !== p.version) errors.push(`${tagFor(p)} was planned, but the tarball is ${tagFor(t)} (${t.file}).`);
    }
  }
  for (const t of tarballs) {
    if (!toPublish.some((p) => p.name === t.name)) errors.push(`${tagFor(t)} was packed but not planned (${t.file}).`);
  }
  return errors;
}
/**
 * An app must resolve one core. When a core version is released, every adapter that takes it
 * as a peer must either be released with it, or already have a published version whose peer
 * range accepts the new core. Otherwise an app that upgrades the core is left with an adapter
 * that rejects it, or (if that adapter still lists the core as a dependency) installs a second one.
 *
 * @param {WorkspacePackage[]} packages
 * @param {WorkspacePackage[]} toPublish
 * @param {Record<string, RegistryEntry>} registry
 * @returns {string[]}
 */
export function checkMatchedSet(packages, toPublish, registry) {
  const errors = [];
  const releasing = new Set(toPublish.map((p) => p.name));
  for (const core of toPublish) {
    for (const dep of packages) {
      if (dep.private || dep.name === core.name || releasing.has(dep.name)) continue;
      if (!dep.peerDependencies || !(core.name in dep.peerDependencies)) continue;
      const published = registry[dep.name]?.latestPeers?.[core.name];
      if (published === undefined) {
        errors.push(
          `${tagFor(core)} is being released, and the published ${dep.name} does not take ${core.name} as a peer. ` +
            `Release ${dep.name} too (add a changeset for it).`
        );
      } else if (!semver.satisfies(core.version, published)) {
        errors.push(
          `${tagFor(core)} is being released, and the published ${dep.name} accepts ${core.name}@${published} only. ` +
            `Release ${dep.name} too (add a changeset for it).`
        );
      }
    }
  }
  return errors;
}
