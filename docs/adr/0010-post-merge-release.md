# ADR 0010 — Post-merge version tag and Release creation

Date: 2026-12-21 · Status: accepted · Stage: release flow (issue #25)
Amended: 2026-12-22 (issue #54 — the version source is the top-level `VERSION` file, not
`package.json`; see ADR 0013)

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
3. **Strong validation, never a guess.** The merged version must be greater than every existing
   `vX.Y.Z` tag (numeric comparison). A merge that does not raise the version, an invalid or
   missing version, a tag already pointing at another commit, or a version already released all
   block: no tag, no Release; one comment on the PR explains why. A blocked record is
   re-evaluated on a later `pr_merged` (for example a follow-up fix commit).
4. **Idempotent through a durable record, tag before Release.** Each `(workspace, tag)` gets a
   `releases` row (`pending → tagged → released`, or `blocked`). The tag is created first and
   re-read from the platform (`listTags`) before creating it, so a restart or a lost receipt
   resumes instead of duplicating. A tag that already exists at the merge commit is adopted (the
   release is created); a tag at another commit blocks. The Release is looked up by tag before
   creation. Every retryable failure leaves the record `pending`/`tagged` and is resumed on the
   readiness timer and at startup. The blocked-PR comment is guarded by a CallIntent keyed by
   (PR, tag, reason), so re-deliveries do not comment twice.
5. **Release notes are generated deterministically from durable state**: the tag heading, the
   linked Issue (`issue #N: title`), the PR (`PR #N: title`) and the PR description with closing
   keywords (`Closes #N`) removed. The title is `Release vX.Y.Z`.
6. **ForgePort grows the minimal release surface**: `getFile`, `listTags`, `createTag`,
   `createRelease`, `findRelease`, `getMergeCommit` on GitHub (`gh`), GitLab (REST v4) and Gitea
   (REST v1). The tag is a lightweight tag at the merge commit on all three.

## Consequences

- A project whose `VERSION` version is not bumped before a merge gets a blocked release and
  a PR comment; this is intentional ("strong validation") and is fixed by a follow-up PR that
  bumps the version and merges.
- Releases are created with the operator's existing platform credentials (gh login / tokenRef);
  no new permission is needed beyond repository write and release creation.
- The plugin creates a lightweight tag; signed/annotated tags and release assets are out of
  scope.
- Turning `release` off in a workspace's card stops both tag and Release creation; existing
  records stay.
