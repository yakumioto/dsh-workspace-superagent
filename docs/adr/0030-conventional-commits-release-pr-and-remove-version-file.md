# ADR 0030 — Derive versions from Conventional Commits, ship a release PR with CHANGELOG, and remove `VERSION`

Date: 2026-12-27 · Status: accepted · Stage: release flow redesign (issue #172, design #170)
Supersedes: ADR 0011 (pre-merge version check), ADR 0013 (`VERSION` as the only version source)
Amends: ADR 0015 (release window derives the version instead of reading declared versions)
Partly supersedes: ADR 0019 (the version-bump gate is removed; auto base sync stays)

## Context

ADR 0013 made a top-level `VERSION` file the only version source and ADR 0015 made every
merged PR declare its concrete version there, with a window taking the highest declaration
and a "version sync PR" writing the combined version before tagging. ADR 0011 added a
pre-merge check that commented on a PR and started a version-bump Run when its `VERSION`
was not a bump, and ADR 0019 made CI require a bump on every PR.

In practice this couples every change to a hand-written version file: a docs-only or
refactor PR still has to edit `VERSION`, a PR cut before a tag silently declares a stale
version, and the release version is the highest declaration rather than the change's
intent. Issue #170 surveyed release-please and picked option B: the plugin keeps being the
multi-platform releaser, borrows release-please's Conventional Commits derivation and
Release PR shape, and removes the `VERSION` file outright (no compatibility path).

## Decision

1. **The next version is derived from Conventional Commits PR titles.** The release window
   reads the merged internal PR titles since the latest `vX.Y.Z` tag: a `!` after the type or
   a `BREAKING CHANGE` footer is `major`, `feat` is `minor`, `fix` is `patch`, and every
   other type (`docs`, `chore`, `refactor`, `perf`, `test`, `build`, `ci`, `style`, `revert`)
   as well as a non-conventional title is `none`. Pre-1.0 behavior follows release-please's
   defaults: `bump-minor-pre-major` and `bump-patch-for-minor-pre-major` are off, so a
   breaking change below 1.0.0 bumps the major. A window whose titles bump nothing closes as
   `no_release`. The highest bump is applied once to the latest tag, skipping versions taken
   by an existing tag or reserved by another unfinished window. No PR declares a version.
2. **`package.json` `version` is the single version carrier.** The top-level `VERSION` file
   and its `package.json` `files` entry are deleted. Every version read and check uses
   `package.json`'s `version` (tag consistency at the tagged commit, the last merged commit
   already having the target, the plugin's own Git update description); `latestTaggedVersion`
   still comes from tags. The tagged version must equal `package.json` `version` at the tagged
   commit.
3. **The Release PR writes the version and the CHANGELOG.** When the last merged commit's
   `package.json` already has the target, the window tags it directly. Otherwise a Worker Run
   on the fixed `release/vX.Y.Z` branch opens a release PR that sets `package.json` `version`
   to the target, keeps `package-lock.json` in sync, and writes the generated `CHANGELOG.md`
   entry (release-please `changelog-sections`: `⚠ BREAKING CHANGES` first, then Features,
   Bug Fixes, Performance Improvements, Reverts, Documentation; hidden types omitted). A human
   merges the PR, and the plugin tags that PR's merge commit with the version in its
   `package.json` (never recomputed after the merge) and creates the platform Release on
   GitHub, GitLab, Gitea or Gitee. npm publishing stays a CI job on push to `main` using
   `package.json` `version`. The window state machine (`open → pending → version_pr → tagged →
   released`, `no_release`, `blocked`) and its recovery/idempotency rules are unchanged.
4. **No pre-merge version check and no per-PR bump gate.** `lib/core/processed.js`'s
   `preMergeVersionCheck`, `lib/core/readiness.js`'s `versionFixEvent` and
   `VERSION_EVENT_KIND` (`pr_version_missing`) are removed; `lib/core/release.js` drops
   `VERSION_FILE`, `parseVersionFile`, `classifyBump`, `checkPreMergeVersion`,
   `preMergeVersionComment`, `checkVersionBump` and `reportInvalidVersion`. A `release` path
   that reads `'VERSION'` via `getFile` is gone. CI's `.github/scripts/check-version.mjs`
   only checks the `package.json` version format and its agreement with `package-lock.json`,
   and prints a non-fatal hint on pull requests whose title is not a Conventional Commit;
   it never fails a PR for not bumping.
5. **PR titles follow Conventional Commits.** The Worker prompt (`prompts.worker`) and the
   `superagent_create_pr` tool description require `type(scope): summary` with `type` in
   feat, fix, docs, chore, refactor, perf, test, build, ci, and `!` or a `BREAKING CHANGE`
   footer for a breaking change. No compatibility path keeps a hand-written `VERSION`. Old
   tags and historical Releases are untouched; the starting point is the current
   `package.json` version and the latest tag (`v0.37.0`). PR #171 (docs-only PR exemption
   from the `VERSION` bump) is superseded and can be closed.

## Consequences

- A docs/chore/refactor PR needs no version edit and contributes no bump; a window with only
  such PRs closes as `no_release`. Feature/fix/breaking PRs are counted once by their title.
- The release PR is the only PR that edits `package.json`, `package-lock.json` and
  `CHANGELOG.md`; a human still merges it, and the tag equals `package.json` at that merge
  commit so npm publish and the platform Release agree.
- The pre-merge version check, its comment, the version-bump Run and the CI bump gate are
  gone: fewer platform reads per readiness poll, no version comment noise, no per-PR version
  gate. A PR title that is not conventional simply contributes no bump; it is not blocked.
- One extra merge (the release PR) remains for any bump; the window still tags directly when
  the last merged commit already has the target version.
- History recorded in ADR 0011 and 0013 is superseded; ADR 0015 and 0019 keep their other
  decisions (window state machine, tag-range release notes, auto base sync).
