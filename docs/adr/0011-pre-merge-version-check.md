# ADR 0011 — Pre-merge version check and version-bump Run

Date: 2026-12-21 · Status: accepted · Stage: release flow follow-up (issue #47)
Amends: ADR 0010 (a version-bump Run is also triggered before the merge)
Amended: 2026-12-22 (issue #54 — the version is read from the top-level `VERSION` file)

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
3. **The pre-merge comment and the post-merge blocked comment point to a fix that can succeed.**
   A blocked merge cannot be unblocked by "merging again" (the merged commit is immutable), so
   the comments now say to raise the version in a follow-up PR and merge it. The follow-up PR
   carries the next free version and its merge produces the tag and Release that include the
   earlier PRs' changes.
4. **The check is skipped while `release` is off, or when the platform read fails or no head
   commit is known.** It never blocks readiness on an unreadable file or tag list; the
   post-merge validation still applies. It stays active after the Issue was marked processed:
   another PR's merge can tag the version this PR already uses.

## Consequences

- A PR that does not raise the version is visible before merging: the Issue stays unprocessed,
  the PR gets a comment, and a Worker Run bumps the version and pushes. The human still merges.
- The Worker prompt rule stays as the primary path; this is the safety net for a forgotten or
  stale bump.
- Each check costs two platform reads per readiness poll (VERSION and tags) per open
  internal PR; the reads are skipped when `release` is off or no head commit is known.
- Existing blocked releases (#42, #44, #46) are covered by a follow-up version bump PR; the
  blocked records stay `blocked` (their merges are fixed commits).
