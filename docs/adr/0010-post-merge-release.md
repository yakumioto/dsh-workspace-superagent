# ADR 0010 — Post-merge version tag and Release creation

> **Superseded (2026-12-28, issue #177):** releases are now IM-confirmed tasks with a Git-tag baseline and a Worker following the project `AGENTS.md`; the `VERSION` file, the release window and the pre-merge version checks are removed. See ADR 0032. This record remains for history.

Date: 2026-12-21 · Status: accepted · Stage: release flow (issue #25)
Amended: 2026-12-22 (issue #54 — the version source is the top-level `VERSION` file, not
`package.json`; see ADR 0013)
Amended: 2026-12-22 (issue #73 — merged PRs are batched by a release window; see ADR 0015)
Amended: 2026-12-22 (issue #88 — an unbumped `VERSION` is not a patch bump; see ADR 0015)

## Context

The desired flow is: user request → feature development → a human merges the PR branch → tag and
Release (when tag/Release is enabled). The user asked for the project version to follow a
`v0.0.0` rule (the agent chooses the next minor/patch), for tags, for Release notes, and for a
strong-validation toggle on the configuration page that is on by default and can be turned off.
The trigger is **after the code is merged**, never before.

The plugin only observes merges through its poll (`pr_merged`); there is no webhook. Version
information lives in a project file, whose content at the merge commit is the only trustworthy
source (a branch can change before the merge, and the merged tree is what shipped). The file
was originally `package.json`; ADR 0013 moves it to a top-level `VERSION` file so repositories
without `package.json` can release.

## Decisions

1. **Trigger: a merged internal PR into the workspace's base branch.** `service.ingest` calls
   the release manager after the router handled a `pr_merged` event. Only internal PRs
   (`source.kind === 'run'`) whose `baseRef` equals `policy.baseBranch` release; external PRs and
   merges into other branches are skipped. The toggle is `workspace.release` (default `true`,
   stored only when `false`, same pattern as `reclaimWorktrees`).
2. **Version rule: strict `X.Y.Z` in `VERSION` at the merge commit, tag `vX.Y.Z`.** An optional
   leading `v` and surrounding whitespace are normalized away; no prerelease, no build metadata;
   anything else blocks the release. The Worker
   prompt states the rule (a feature bumps the minor, a fix the patch) when release is enabled,
   so the agent that wrote the PR bumps the version before the merge.
3. **A release window batches merged PRs (ADR 0015).** Merges are collected into a
   per-workspace `releaseWindowMs` window (default 5 minutes). Each PR's `VERSION` at its merge
   commit declares its concrete version; when the window closes the window releases the highest
   version declared above the latest `vX.Y.Z` tag, and a window with no such declaration closes
   without a release. A missing or invalid `VERSION` is reported once on that PR (naming
   `VERSION`) and counts as a patch bump instead of blocking the window.
4. **Idempotent through a durable window record, tag before Release.** Each window gets a
   `releases` row (`open → pending → tagged → released`). The tag is created at the last merged
   PR's merge commit and re-read from the platform (`listTags`) before creating it, so a restart
   or a lost receipt resumes instead of duplicating. A tag that already exists at the merge
   commit is adopted; a tag at another commit takes the next patch version and is never moved.
   The Release is looked up by tag before creation. Every retryable failure leaves the record
   `pending`/`tagged` and is resumed on the release timer and at startup.
5. **Release notes are generated deterministically from durable state**: the tag heading and
   every PR of the window (`PR #N: title` with its linked Issue `Issue #N: title`). The title
   is `Release vX.Y.Z`.
6. **ForgePort grows the minimal release surface**: `getFile`, `listTags`, `createTag`,
   `createRelease`, `findRelease`, `getMergeCommit` on GitHub (`gh`), GitLab (REST v4) and Gitea
   (REST v1). The tag is a lightweight tag at the merge commit on all three.

## Consequences

- A project whose `VERSION` version is not bumped before a merge is flagged before the merge
  (ADR 0011) and, if merged anyway, contributes no bump to its window (a missing or invalid
  `VERSION` falls back to a patch bump); a window with no bump releases nothing.
- Releases are created with the operator's existing platform credentials (gh login / tokenRef);
  no new permission is needed beyond repository write and release creation.
- The plugin creates a lightweight tag; signed/annotated tags and release assets are out of
  scope.
- Turning `release` off in a workspace's card stops both tag and Release creation; existing
  records stay.
