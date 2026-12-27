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

1. **The next version is derived from Conventional Commits PR titles against the latest
   Git tag.** The release window reads the merged internal PR titles since the latest
   `vX.Y.Z` tag: a `!` after the type or scope (for example `feat(api)!: ...`) is `major`,
   `feat` is `minor`, `fix` and `perf` are `patch`, and every other type (`docs`, `chore`,
   `refactor`, `test`, `build`, `ci`, `style`, `revert`) as well as a non-conventional title
   is `none`. Only the PR title is read; a `BREAKING CHANGE` footer in the PR body is not
   read. Pre-1.0 behavior follows release-please's defaults: `bump-minor-pre-major` and
   `bump-patch-for-minor-pre-major` are off, so a breaking change below 1.0.0 bumps the
   major. A window whose titles bump nothing closes as `no_release`. The highest bump is
   applied once to the latest tag, skipping versions taken by an existing tag or reserved
   by another unfinished window. No PR declares a version.
2. **The latest Git tag is the version baseline; the plugin core reads no version file.**
   The top-level `VERSION` file is gone and the plugin never parses `package.json` or any
   other manifest to learn a version: the tag history is the source of truth. This core has
   no per-language adapters, so it works for a repository without a `package.json` (Go,
   Java, Python, Docker, ...) exactly as for a Node package. For this repository's own CI,
   `.github/scripts/check-version.mjs` still checks that `package.json` declares a strict
   `X.Y.Z` version and that `package-lock.json` mirrors it, so an npm publish never goes
   out with the two disagreeing; that check is a property of this repository, not of the
   plugin core.
3. **The Release PR writes the version files and the CHANGELOG, on a fixed branch.** A
   Worker Run on the fixed `release/<baseBranch>` branch opens (or updates) ONE release
   PR to the base branch. The Worker follows the project's own conventions (and its
   `AGENTS.md`) to update the repository's version files — for example `package.json` and
   `package-lock.json`, `pom.xml`, `pyproject.toml` or `Cargo.toml` — and writes the
   generated `CHANGELOG.md` entry (release-please `changelog-sections`: `⚠ BREAKING CHANGES`
   first, then Features, Bug Fixes, Performance Improvements, Reverts, Documentation;
   hidden types omitted). A project with no version file only gets the `CHANGELOG.md` entry:
   no file is required for a release to succeed. The same worker prompt also tells the
   Worker to update the existing PR instead of opening a new one.
4. **The release PR is continuously maintained (release-please style).** While the release
   PR is open, later business PRs merged into the base branch join the SAME release window;
   the target version and CHANGELOG entry are recomputed from the latest tag and all pending
   PR titles, and the same branch / same release PR is updated (there is at most one active
   release PR per workspace and base branch). `releaseWindowMs` (default 5 minutes) only
   delays the FIRST release PR: it starts at the first merge of a new window, and once a
   window is open subsequent merges do not open a later window. A business PR merged while
   the release PR is open joins the window and triggers a Worker Run to refresh that same
   PR. No new window is started until the current window is finished, and a release PR
   itself never joins a release window.
5. **Before tagging, the merged release PR is verified against the complete pending
   scope.** When a human merges the release PR, the plugin checks that the merged PR covers
   every business PR that is pending in the window (same version and same PR list as the
   current target), that its tag does not already point at another commit, and that its
   version is above the latest tag. If not (a business PR merged after the release PR was
   prepared, a tag was taken, or the merged snapshot is stale), the plugin never moves a tag
   and never tags a stale release PR: it opens a corrective release PR for the next
   available version on the same `release/<baseBranch>` branch, bounded by `retryLimit`.
   Reaching the limit stops the window in terminal `blocked` with its error; an operator can
   recover it from the control panel (`recoverRelease`), which resets the round to `pending`
   with the retry counter cleared, and the call is idempotent. The same commit SHA is never
   commented on twice.
6. **PR titles follow Conventional Commits.** The Worker prompt (`prompts.worker`) and the
   `superagent_create_pr` tool description require `type(scope): summary` with `type` in
   feat, fix, docs, chore, refactor, perf, test, build, ci, style, revert; add `!` after the
   type or scope for a breaking change. This repository's CI (`.github/scripts/check-version.mjs`)
   fails a pull request whose title is not such a Conventional Commit, because the release
   window derives the next version from those titles and a non-conforming title would
   silently contribute no bump; other repositories decide their own CI rules.
7. **No pre-merge version check and no per-PR bump gate.** `lib/core/processed.js`'s
   `preMergeVersionCheck`, `lib/core/readiness.js`'s `versionFixEvent` and
   `VERSION_EVENT_KIND` (`pr_version_missing`) are removed; `lib/core/release.js` drops
   `VERSION_FILE`, `parseVersionFile`, `classifyBump`, `checkPreMergeVersion`,
   `preMergeVersionComment`, `checkVersionBump` and `reportInvalidVersion`. Old tags and
   historical Releases are untouched; the starting point is the current `package.json`
   version and the latest tag (`v0.37.0`). PR #171 (docs-only PR exemption from the `VERSION`
   bump) is superseded and can be closed. npm publishing stays a CI job on push to `main`
   using `package.json` `version`; the release PR is the only PR that normally edits it.

## Consequences

- A docs/chore/refactor PR needs no version edit and contributes no bump; a window with only
  such PRs closes as `no_release`. Feature/fix/breaking PRs are counted once by their title.
- The release PR is the only PR that normally edits the version files and `CHANGELOG.md`; a
  human still merges it, and the tag is created on that merge commit. The tag is the version
  baseline, so the next release never depends on a repository file agreeing with it.
- The plugin works for projects without a `package.json`: the Worker updates whatever
  version files the project has (or just the CHANGELOG) and the tag is still created.
- The release PR is one long-lived PR on `release/<baseBranch>`: later merges update the same
  PR instead of opening a new window, so the pending range is always reflected in one place.
  A merge of that PR after the scope moved on is corrected through a new release PR rather
  than tagging a stale one; repeated failures stop the window in `blocked` and an operator
  recovers it from the panel.
- The pre-merge version check, its comment, the version-bump Run and the CI bump gate are
  gone: fewer platform reads per readiness poll, no version comment noise, no per-PR version
  gate. A PR title that is not conventional simply contributes no bump in other repositories;
  this repository's own CI rejects it.
- One extra merge (the release PR) remains for any bump.
- History recorded in ADR 0011 and 0013 is superseded; ADR 0015 and 0019 keep their other
  decisions (window state machine, tag-range release notes, auto base sync).

## Amendment — release state machine hardening (issue #175, 2026-12-28)

The second review of PR #173 found five state-machine and data-safety defects. The
release flow now follows three invariants:

1. **One workspace's release-state mutations are serial.** `onPrMerged`, `tick` and
   `recoverRelease` run on a per-workspace promise queue, and `save()` re-reads the
   latest durable record before merging its patch. A PR merged while a tick is waiting
   on `listTags()` therefore joins the window instead of being overwritten by an older
   copy of the record.
2. **A merged release PR freezes its release scope.** When the release PR merge is
   confirmed — from the merge event or from the polling path, which now share one
   handler — the record freezes `frozenVersion`, `frozenTag`, `frozenItemPrs` and the
   merged head, and keeps `versionPrRunId` (a still-queued refresh Run proves the merged
   snapshot is stale). After the freeze no new business PR joins that window. The head
   of the merged PR is verified against the confirmed `superagent_push` receipt of the
   release Worker Run (`prHeadSha`); the snapshot has to match the frozen version and PR
   set, and the Worker Run has to have succeeded, before the tag is created.
3. **Every recovery checks remote facts first.** After a tag is created the target
   version/tag/SHA stay frozen: a restart lists the tags and, when the tag already
   exists on that SHA, finishes the Release (creating it if missing) without bumping
   again; when the tag is absent it creates the frozen tag; when the tag points at
   another commit it prepares a corrective release PR. `updateTarget()` never recomputes
   a merged (frozen) window, so a tag the plugin itself created cannot become the next
   baseline.

A later window that releases every PR of an earlier `blocked` window marks that window
`superseded`; recovery refuses for it (`already-released`), and `recoverRelease` filters
out PRs already present in a released window before resetting a blocked window.

The release Worker now has its own prompt key (`prompts.release`): the ordinary
`prompts.worker` tells a Worker not to edit version files/CHANGELOG/tags, while
`prompts.release` carries the release-PR instructions. `superagent_create_pr` documents
only the title `!` for a breaking change (a `BREAKING CHANGE` footer is not read), and
`.github/workflows/ci.yml` listens to `pull_request` `edited` so an edited title is
re-checked. Worktree adoption requires a durable ticket/Run/release record for the
branch; a plugin-shaped directory name alone (for example a user's
`.worktrees/release-hotfix`) is never adopted or reclaimed.

## Amendment — release integrity (issue #176, 2026-12-28)

The third review of PR #173 found five ways a release could still publish or
claim something it did not prove. The flow now enforces:

1. **Desired state and confirmed Worker state are separate fields.**
   `version`/`tag` are the desired target; `prVersion`/`prItemPrs` are the
   snapshot a Worker Run was asked to write for the current dispatch, and
   `prHeadSha` is the head its confirmed push left. The snapshot only counts
   when that Run (`versionPrRunId`) succeeded; a failed dispatch of a refresh
   Run (a throwing `startVersionRun`) keeps the previous confirmed snapshot and
   saves the error, so it can never certify a newer target. A window with no
   successful Run is never tagged.
2. **Missing verification evidence fails closed.** The merged release PR head
   must match a confirmed push receipt (`superagent_push` or
   `superagent_create_pr`, bound to the release branch). If either the merged
   head or the confirmed push head is absent, the round is corrected instead
   of tagged. A Worker that pushed with a bare `git push` therefore cannot
   release without a second look.
3. **All publishing entrances enforce the same checks.** The merge event and
   the polling path share the handler and both reject a release PR merged from
   a different head branch, into a different base branch, or from another
   repository.
4. **A `tagged` restart verifies the remote tag first.** The recorded freeze
   SHA is compared with the remote tag: a tag on another commit prepares a
   corrective release PR, a missing tag is recreated on the frozen SHA, and
   only a matching tag proceeds to create the Release. A moved remote tag can
   never be published.
5. **A correction recomputes the complete pending scope.** The corrective
   target is derived from the latest tag and every pending PR title (not from
   the version frozen in the merged PR), so a breaking PR that arrived before
   the merge event is included.
6. **Worktree ownership is an ownership marker, not history.** Creating a
   worktree writes a workspace/repository ownership marker into its git admin
   directory (never into the working tree). Adoption requires that marker; for a tree created
   before the marker existed, a durable ticket or Run on the branch counts,
   except on a release branch where only a live attempt (in-flight window,
   open release PR ticket, queued/running release Run) counts. A finished
   release record (`released`/`superseded`/`no_release`/`blocked`) is history
   and cannot adopt a directory an operator created on the same branch by
   hand.
