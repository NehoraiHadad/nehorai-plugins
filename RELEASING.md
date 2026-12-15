# Releasing `@nehorai/*`

Rules:

- **A version is published only from `main` as it is on origin, and tagged on origin at that commit.**
  `pnpm release` refuses anything else, reads every manifest and changeset from that commit, and
  builds the tarballs from a fresh worktree of it, so nothing from the local checkout (untracked files, edits, CRLF) can enter them.
- **Only the owner publishes:** `npm stage publish`, then approval with the owner's 2FA.
  CI never publishes. No long-lived npm token exists anywhere: not in CI secrets, not in an
  env var, not in a committed or local `.npmrc`. Authenticate with `npm login` when the CLI asks.
- **One core per app.** The adapters (`payments-sumit`, `-paypal`, `-nextjs`, `-il`, `-stripe`,
  `-drizzle`) take `@nehorai/payments` as a peer dependency. A core release must either include
  an adapter or stay inside the peer range of that adapter's published version.
  `pnpm release` checks this against the registry.

## 1. Every PR: a changeset per changed package

```sh
pnpm changeset          # pick the packages, the bump, and write the changelog line
```

CI runs `pnpm check:changesets origin/main`: every package whose shipped files changed must be
named by a changeset added in the PR. Tests, `vitest.config.*` and `CHANGELOG.md` are exempt.

Bumps while a package is below 1.0.0: `minor` for a feature or any breaking change (including
a dependency moving to `peerDependencies`), `patch` for a fix. A core `minor` leaves the
adapters' published `^0.x` peer range, so the same PR adds a changeset for every adapter.

## 2. Release PR: apply the versions

```sh
git switch -c chore/release origin/main
pnpm changeset version      # bumps versions, writes CHANGELOG.md, deletes the changesets
pnpm install                # refreshes the lockfile if anything changed
git add -A
git commit -m "chore(release): version packages"
```

Open the PR, let CI pass, merge it into `main`.

## 3. Owner: verify, pack, tag, stage, approve

From a checkout with no local work (`git status` empty), with `gh` logged in, once CI is green on `main`:

```sh
git switch main
git pull --ff-only
pnpm install --frozen-lockfile
pnpm release        # verifies, then installs, builds, tests and packs in a fresh worktree of HEAD
```

`pnpm release` creates no tag and publishes nothing. Only when every check, build and test passed
and each tarball in `./release` is the planned `name@version`, it prints, in order:

1. one `git push --atomic origin <sha>:refs/tags/<name>@<version> ...` command that tags the
   released commit on origin, all tags or none (omitted when origin already has them at that
   commit). If it fails, stop: stage nothing;
2. one `stage publish` command per tarball. Run each one, then approve every stage id it returns:

```sh
npx -y npm@11.21.3 stage publish ./release/<tarball>.tgz --access public
npx -y npm@11.21.3 stage approve <stage-id>      # asks for the 2FA code
```

A refused release therefore leaves no tag behind. `pnpm release:check` runs the same checks
without building or packing.

Why these exact tools:

- **`pnpm pack`, then `npm stage publish <tarball>`.** The manifests use `workspace:` ranges,
  which only pnpm rewrites into real versions. `npm publish` from a package folder would publish
  `workspace:^` literally.
- **`npx -y npm@11.21.3`.** Node 22.19 ships npm 10, which has no `stage` command.
- `.changeset/config.json` sets `stagedPublishing: true`, so a `changeset publish` run by mistake
  stages instead of publishing. It is not part of this process.

## 4. After approval

```sh
npm view @nehorai/<package>@<version> peerDependencies dependencies
```

Then each app upgrades every `@nehorai/payments*` package together, in its own PR, pinned to exact
versions, and checks after a clean install that it resolves one core:

```sh
pnpm why @nehorai/payments      # must print "Found 1 version of @nehorai/payments"
```

An app that uses an adapter must list `@nehorai/payments` in its own `dependencies`
(dorgames today lists only `payments-sumit`).

## What `pnpm release` refuses

| Condition | Why |
| --- | --- |
| Uncommitted or untracked files (whatever `status.showUntrackedFiles` says) | the release must be a commit |
| A branch other than `main`, or HEAD ≠ `origin/main` | `payments-paypal@0.2.2` was once published from an unmerged branch |
| A CI job (`check`, `postgres`, `firestore-emulator`) that has not passed in a push run on `main` at exactly this commit, or that `gh` cannot read (a pull-request run tests a temporary merge commit, so it does not count) | the owner's machine hid two failures that CI showed (2026-12-15) |
| Pending `.changeset/*.md` files | versions must be applied and merged first |
| A `<name>@<version>` tag on origin that points at another commit | every published version maps to the one commit it was built from |
| A file in `./release` whose own `package.json` is not a planned `name@version`, or a missing, extra or duplicated tarball | what is staged is exactly what was checked |
| A core version outside a non-released adapter's published peer range | apps would get an adapter that rejects the core, or a second core |
| `pnpm view` failing with anything but a definite 404 | it never guesses what is published |
| Install, build, typecheck or tests failing in the fresh worktree, or the build changing files | the tarball must be what CI tested |
