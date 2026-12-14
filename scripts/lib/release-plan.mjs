// Pure release-planning rules, free of I/O so they can be tested.
// scripts/release.mjs gathers the facts (git, the npm registry, manifests) and calls planRelease().
import semver from 'semver';

/**
 * @typedef {{ name: string, version: string, private?: boolean, dir: string,
 *             peerDependencies?: Record<string, string> }} WorkspacePackage
 * @typedef {{ versions: string[], latestPeers: Record<string, string> | null }} RegistryEntry
 *   versions: every published version ([] when the package was never published);
 *   latestPeers: peerDependencies of the highest published version (null when none).
 * @typedef {{
 *   packages: WorkspacePackage[],
 *   registry: Record<string, RegistryEntry>,
 *   remoteTags: Record<string, string>,   // tag name -> commit sha, as origin has them
 *   porcelain: string,                    // `git status --porcelain --untracked-files=all`
 *   branch: string,
 *   head: string,
 *   originMain: string,
 *   pendingChangesets: string[],
 * }} ReleaseFacts
 */

export const tagFor = (pkg) => `${pkg.name}@${pkg.version}`;

/**
 * What may be published from this checkout, and every reason to refuse.
 * A release is cut only from a clean `main` equal to `origin/main`, after `changeset version`
 * was merged, with every new version tagged on origin at that commit.
 *
 * @param {ReleaseFacts} facts
 * @returns {{ errors: string[], toPublish: WorkspacePackage[] }}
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

  const isPublished = (p) => (facts.registry[p.name]?.versions ?? []).includes(p.version);
  const toPublish = facts.packages.filter((p) => !p.private && !isPublished(p));

  for (const pkg of toPublish) {
    const sha = facts.remoteTags[tagFor(pkg)];
    if (sha === undefined) {
      errors.push(
        `${tagFor(pkg)} is not published and origin has no such tag. ` +
          'Run `pnpm changeset git-tag` and `git push origin --tags`.'
      );
    } else if (sha !== facts.head) {
      errors.push(`Tag ${tagFor(pkg)} on origin points at ${sha.slice(0, 7)}, not at HEAD ${facts.head.slice(0, 7)}.`);
    }
  }

  errors.push(...checkMatchedSet(facts.packages, toPublish, facts.registry));
  return { errors, toPublish };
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
