# ADR 0011 — Pre-merge version check and version-bump Run

Date: 2026-12-21 · Status: accepted · Stage: release flow follow-up (issue #47)
Amends: ADR 0010 (a version-bump Run is also triggered before the merge)
Amended: 2026-12-22 (issue #54 — the version is read from the top-level `VERSION` file)
Amended: 2026-12-22 (issue #73 — the check is an early warning for the release window; see
ADR 0015)
Amended: 2026-12-22 (issue #88 — an unbumped `VERSION` contributes no bump; a window with no
bump closes without a release; see ADR 0015)
Amended: 2026-12-23 (issue #98 — the PR's `VERSION` must also be strictly above the base
branch's current `VERSION`; see ADR 0019)
Amended: 2026-12-27 (issue #170 — a documentation-only PR skips the pre-merge version
check, its comment and its version-bump Run; see ADR 0019)

## Context

ADR 0010 made the post-merge release a strong validation: the project version at the
merge commit must be higher than every existing `vX.Y.Z` tag, otherwise the release is blocked
with a PR comment and a durable `blocked` record that never retries. The version was bumped
only by the Worker prompt rule, which depends on the author remembering it; a PR branch created
before a tag existed silently keeps the old version. That is what happened to PR #42 and PR #44
after `v0.5.0` was tagged: both merged with `0.5.0`, both got `version-already-released`, and
neither got a tag or Release. Nothing surfaced the problem before the human merged.

## Decision

1. **The same version check runs before the merge in the readiness poll.** It is active when
   the workspace's `release` policy is on. For every open internal PR with a linked Issue,
   readiness reads the top-level `VERSION` file at the PR head and the platform tags and runs the same strict
   check as the release (`X.Y.Z`, strictly higher than the latest `vX.Y.Z` tag). The check is
   not limited to a ready PR: a PR with pending CI or a conflict is checked too, so the missing
   bump is reported as early as possible. A failing check keeps the Issue out of `processed`
   (not ready to merge) and posts one comment on the PR, guarded by a CallIntent keyed by
   (PR, head commit, version, latest tag, reason), so a re-poll never comments twice and a new
   head, version or tag is checked again.
2. **A failing check starts a version-bump Run on the PR branch.** It ingests a synthetic
   `pr_version_missing` event (same pattern as `pr_conflict_detected`), with a providerEventId
   bound to the head commit and the failed check; the router dedupes repeated polls and a new
   head or a new tag asks again. The event is a normal internal-PR trigger for a work Run; it
   does not overwrite the PR title or body.
3. **The pre-merge comment points to a fix that can succeed.** The release window (ADR 0015)
   counts a missing or invalid `VERSION` as a patch bump, while a valid version at or below the
   latest tag contributes no bump (a window with no bump releases nothing). The comment asks the
   author to raise `VERSION` before merging so the window carries the intended version; a
   follow-up PR is optional rather than required to unblock a release.
4. **The check is skipped while `release` is off, or when the platform read fails or no head
   commit is known.** It never blocks readiness on an unreadable file or tag list; the
   post-merge validation still applies. It stays active after the Issue was marked processed:
   another PR's merge can tag the version this PR already uses. A documentation-only PR
   (only `docs/**`, root `README.md` / `README.en.md`, `GLOSSARY.md` and
   `.github/ISSUE_TEMPLATE/**` changed; see `isDocumentationOnly` in
   `lib/core/release.js`) is also skipped — it gets no version comment and no
   `pr_version_missing` Run — because its merge produces no version; an unreadable changed
   file list keeps the check.

## Consequences

- A PR that does not raise the version is visible before merging: the Issue stays unprocessed,
  the PR gets a comment, and a Worker Run bumps the version and pushes. The human still merges.
- The Worker prompt rule stays as the primary path; this is the safety net for a forgotten or
  stale bump.
- Each check costs two platform reads per readiness poll (VERSION and tags) per open
  internal PR, plus one changed-files read (`listPrFiles`) when the version would
  otherwise fail its bump check (up to three reads for a failing check); the reads are
  skipped when `release` is off or no head commit is known.
- A PR merged with a missing or invalid `VERSION` still releases through its window as a patch
  bump; a valid but unbumped `VERSION` contributes no bump, so a window with no bump closes
  without a release. The early warning remains the way to get the intended version.
