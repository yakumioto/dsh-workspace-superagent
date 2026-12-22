# ADR 0015 — A release window batches merged PRs into one tag and Release

Date: 2026-12-22 · Status: accepted · Stage: release flow redesign (issue #73)
Amends: ADR 0010 §1, §3, §4, §5; ADR 0011 §3; ADR 0013 (the version stays the source of each
PR's declared bump)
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

## Decision

1. **A configurable release window collects merged internal PRs.** `workspace.releaseWindowMs`
   (default 5 minutes = 300000 ms, `0` releases immediately) is the time from the first merged
   internal PR of a window to the unified release. Later merges join the open window without
   extending it. Only internal PRs merged into the workspace's base branch join a window
   (`release: false` still disables the flow).
2. **Each merged PR contributes its declared bump level.** At its merge commit the plugin reads
   the top-level `VERSION` file and classifies it against the latest `vX.Y.Z` tag: a higher
   major is `major`, a higher minor (same major) is `minor`, otherwise `patch` (a stale or
   unbumped version also falls back to `patch`). A missing or invalid `VERSION` at that commit
   is reported on the PR once (naming `VERSION`, guarded by the CallIntent ledger) and counts as
   `patch`; it no longer blocks the whole window.
3. **One release per window, with the highest bump level.** When the window closes the plugin
   takes the highest level among its PRs (`major` > `minor` > `patch`) and applies it once to
   the latest `vX.Y.Z` tag at release time. It creates one lightweight tag `vX.Y.Z` at the last
   merged PR's merge commit and one platform Release titled `Release vX.Y.Z`. Release notes
   list every PR of the window, its title and linked Issue.
4. **Durable window records and idempotent writes.** A `releases` row per
   `(workspace, repository, first PR)` holds `state: open → pending → tagged → released`, the
   window's `openedAt`/`dueAt` and its `items` (PR number, title, linked Issue, merge commit,
   declared version, bump level). A re-delivered merge never adds the PR twice; a retry or
   restart resumes resolving, tagging and releasing without duplicating a tag or a Release. If
   another release took the computed version while the window was resolving, the tag moves to
   the next patch version; an existing tag at another commit is never moved.
5. **The pre-merge version check remains an early warning (ADR 0011).** Readiness still reports
   a PR whose `VERSION` is not above the latest tag, starts the version-bump Run, and keeps the
   Issue out of `processed`; this is not a merge gate. With the window, a PR merged anyway is
   counted as a patch bump rather than blocked.

## Consequences

- Merging several PRs within the window produces one tag and one Release that lists all of
  them; parallel PRs that declare the same version no longer collide or auto-increment one by
  one.
- The window length is configurable per workspace (`releaseWindowMs`, default 5 minutes).
- A release can be up to one window duration after the first merge; the service timer wakes at
  the window's due time rather than waiting for a full readiness poll.
- The declared `VERSION` at the tag may differ from the released version when the window
  combines bumps (for example a patch PR merged together with a minor PR releases under the
  minor version); the Release notes and durable record keep every PR and its bump level.
- A window with only patch PRs releases one patch bump, not one per PR.
