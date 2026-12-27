# ADR 0015 — A release window batches merged PRs into one tag and Release

Date: 2026-12-22 · Status: **amended by ADR 0030** (2026-12-27) · Stage: release flow redesign (issue #73);
amended by issue #82 (version sync PR)
Amended: 2026-12-22 (issue #88 — an unbumped `VERSION` is not a patch bump; the window targets
the highest declared version and closes without release when nothing is above the latest tag)
Amended: 2026-12-22 (issue #90 — retry-exhausted `version_pr` records re-judge to `no_release`
or stop in terminal `blocked` and release their reserved version; a window's own merge commit
that already declares its highest version is tagged directly even when another window reserved it)
Amended: 2026-12-22 (issue #92 — Release notes cover the tag range: every PR in the windows
after the previous released window through the releasing window, including `no_release`
windows, once per PR and in merge order)
Amended: 2026-12-23 (issue #98 — the pre-merge early warning also requires the PR's `VERSION`
to be strictly above the base branch's `VERSION`; version sync PRs are exempt; see ADR 0019)
Amends: ADR 0010 §1, §3, §4, §5; ADR 0011 §3; ADR 0013 (the version stays the source of each
PR's declared bump)
Amended: 2026-12-27 (issue #172 — the `VERSION` file is removed and the next version is derived
from Conventional Commits PR titles; the window no longer reads a declared version per PR, the
release PR writes `package.json` + lockfile + `CHANGELOG.md`, and the tag version equals
`package.json` `version` at the tagged commit. The pre-merge check is removed. See ADR 0030)
Amended: 2026-12-27 (issue #174 — the latest Git tag is the version baseline and the core reads
no version file: the release PR runs on the fixed `release/<baseBranch>` branch and is kept up to
date in place, the Worker updates the repository's version files following its conventions (or
only `CHANGELOG.md` when there are none), and after a merge the pending scope is verified before
tagging (a stale scope or a taken tag produces a corrective release PR, bounded by `retryLimit`,
then terminal `blocked` recoverable from the panel). See ADR 0030)

Supersedes: the per-merge release model of ADR 0010

## Context

Per-merge releases made every merged PR grab its own tag. Parallel PRs cut from the same base
each declared the same next version, so the first merge took the tag and the later merges were
blocked (or had to auto-increment), producing fragmented Releases and a race the author could
not control. The desired flow is to let a human merge several PRs in a short window and release
them together:

- merge #76 (patch) at 10:00
- merge #77 (minor) at 10:01
- merge #78 (patch) at 10:03
- at 10:05 publish one `v0.15.0` whose Release notes list #76, #77 and #78

Each PR still declares its intended release bump in the top-level `VERSION` file (ADR 0013);
the window combines those declarations instead of treating the version as one exclusive tag.

Tagging the last merged PR directly left the tag version and the repository files out of sync:
a patch PR merged after a minor PR has `VERSION=0.14.1` at its merge commit while the window
tags `v0.15.0`. The repository's manifest / npm publish flow verifies that `VERSION` and
`package.json` agree with the released version, and the next PR's pre-merge check compares
`VERSION` with the latest tag, so the tagged commit must actually declare the released version.

## Decision

1. **A configurable release window collects merged internal PRs.** `workspace.releaseWindowMs`
   (default 5 minutes = 300000 ms, `0` releases immediately) is the time from the first merged
   internal PR of a window to the unified release. Later merges join the open window without
   extending it. Only internal PRs merged into the workspace's base branch join a window
   (`release: false` still disables the flow).
2. **Each merged PR contributes its declared version.** At its merge commit the plugin reads
   the top-level `VERSION` file and classifies it against the latest `vX.Y.Z` tag: a higher
   major is `major`, a higher minor (same major) is `minor`, a higher patch is `patch`, and a
   version at or below the latest tag is `none` (it contributes nothing). A missing or invalid
   `VERSION` at that commit is reported on the PR once (naming `VERSION`, guarded by the
   CallIntent ledger) and counts as `patch`; it no longer blocks the whole window.
3. **One release per window, at the highest declared version, written into the repository
   before tagging.** When the window closes the plugin takes the highest concrete version
   declared by its PRs that is above the latest `vX.Y.Z` tag (skipping versions already taken
   by a tag or reserved by another unfinished window, unless the window's last merged commit
   already declares that version: then it is tagged directly instead of bumped). When no PR
   declares a version above the
   latest tag, the window closes as `no_release`: no version sync PR, tag or Release is
   created. If the last merged PR's merge commit already declares exactly the target version in
   `VERSION` (and in `package.json` when the repository has one), the plugin tags that merge
   commit directly. Otherwise the window
   enters `version_pr`: a Worker Run on the fixed branch `release/vX.Y.Z` updates the top-level
   `VERSION` file (and `package.json` / lockfile / other version files per repository
   convention), commits, pushes and opens a version sync PR. A human merges that PR; the plugin
   then creates one lightweight tag `vX.Y.Z` at **the version PR's merge commit**, using the
   version declared by `VERSION` at that commit (the version is never recomputed after the
   merge), and one platform Release titled `Release vX.Y.Z`. Release notes cover the tag
   range rather than only the releasing window: every original PR in the windows after the
   previous released window up to and including the releasing one, including PRs from windows
   that closed as `no_release` (their commits are in the tag's range), in merge order and once
   per PR, with title and linked Issue. A version sync PR is never listed. A version sync PR
   is marked as a release PR and never joins a new release window.
4. **A release never creates a tag that disagrees with the tagged commit.** Before creating a
   tag the plugin verifies `VERSION` and (when present) `package.json` at the target commit; any
   mismatch, invalid version or unparsable manifest stops the window in its `version_pr` state without a tag, with
   the reason recorded and commented on the PR once. If the computed version was taken by
   another commit in the meantime, the existing tag is never moved: the window prepares the
   next available patch version through a new version sync PR. Windows are released in order:
   a later window that opened while an earlier window's version PR was still open waits for the
   earlier window to finish, then computes from the tag it produced.
5. **Durable window records and idempotent writes.** A `releases` row per
   `(workspace, repository, first PR)` holds `state: open → pending → version_pr → tagged →
   released`, or `no_release` when nothing is above the latest tag, or `blocked` when a
   version sync PR exhausts its retry limit with a remaining bump), the window's
   `openedAt`/`dueAt`, its `items` (PR number, title, linked Issue,
   merge commit, declared version, bump level), the version PR's fixed branch / number / Run /
   merge commit and its attempt count. A re-delivered merge never adds the PR twice; a retry or
   restart resumes resolving, reuses an already-open version PR (by branch or recorded number)
   instead of creating another, and resumes tagging and releasing without duplicating a tag or
   a Release. A retry limit bounds repeated Worker Runs that fail to open the version PR. Once
   the limit is spent the window re-judges its declarations against the latest tag: a window
   with no bump closes as `no_release`, otherwise it stops in the terminal `blocked` state with
   its error, releasing its reserved version and no longer blocking later windows. A leftover
   exhausted `version_pr` record is recovered on the next tick without manual storage edits.
6. **The pre-merge version check remains an early warning (ADR 0011, amended by ADR 0019).**
   Readiness still reports a PR whose `VERSION` is not above the latest tag or the base
   branch's current `VERSION`, starts the version-bump Run, and keeps the Issue out of
   `processed`; this is not a merge gate. With the window, a PR merged with an
   unbumped version contributes no bump (a window with no bump releases nothing), while a
   missing or invalid `VERSION` falls back to a patch bump; the version sync PR is what fixes
   the files before release.

## Consequences

- Merging several PRs within the window produces one tag and one Release that lists all of
  them; parallel PRs that declare the same version no longer collide or auto-increment one by
  one.
- The tag version equals `VERSION` (and `package.json`, when present) at the tagged commit, so
  the repository's manifest check and npm publish flow succeed for the released version.
- Mixed-bump windows add one human merge: a Worker opens the version sync PR on a fixed
  `release/vX.Y.Z` branch and a human merges it before the plugin tags. When the last merged
  commit already declares the window version, that extra PR is skipped.
- The window's `version_pr` state and record keep the fixed branch, PR number and Worker Run
  durable, so a restart or failure resumes instead of opening a duplicate PR.
- A release can be up to one window duration after the first merge plus the time a human takes
  to merge the version sync PR; the service timer wakes at the window's due time rather than
  waiting for a full readiness poll.
- The declared `VERSION` at the tagged commit may differ from some original PR's declaration
  when the window combines bumps (the version sync PR writes the combined version); the
  Release notes and durable record keep every PR and its bump level.
- A window with PRs declaring the same version releases that version once, not once per PR;
  PRs that keep the current tagged version do not accumulate patch versions across windows,
  and a window whose PRs declare nothing above the latest tag releases nothing.
