# ADR 0032 — Releases are IM-confirmed tasks: Git tag is the baseline, a Worker follows AGENTS.md, CI validates the version PR

> **Renumbered (2026-12-30, issue #233):** this record was filed as ADR 0030, a number already taken by ADR 0030 — Borrow an idle host Agent and defer a held Session for Worker Runs (added 2026-12-28, earlier the same day). It keeps its content; only the number changed.

Date: 2026-12-28 · Status: accepted · Stage: release flow redesign (issue #177)
Supersedes: ADR 0010 (post-merge release), ADR 0011 (pre-merge version check), ADR 0013 (`VERSION` as version source), ADR 0015 (release window), the version-gate part of ADR 0019
Supersedes the unmerged PR #173 design (Conventional Commits release windows with a continuously updated release PR)

## Context

The previous release flow made a top-level `VERSION` file the only version source and required
every Worker PR to raise it. Every change, including a docs-only fix, had to edit `VERSION`;
CI required a bump on every PR, and readiness commented on and started version-bump Runs for PRs
that did not. After merges, a fixed release window (`releaseWindowMs`, 5 minutes) collected the
declared versions, sometimes opened a Worker version sync PR on `release/vX.Y.Z`, and tagged the
merge commit of the highest declaration above the latest tag. The plugin had to understand
Node `package.json`/lockfile semantics to verify the version files, and the flow triggered
releases automatically from a clock rather than from a human decision.

Issue #177 replaces this with three layers of responsibility:

- the latest `vX.Y.Z` Git tag is the released version;
- the plugin computes and freezes one target version per release task and creates the tag and
  platform Release;
- the project's `AGENTS.md` tells the Worker how to change its version declarations, and the
  project's CI validates the version PR against the branch's target version.

## Decision

1. **No top-level `VERSION` file and no release window.** The repository has no `VERSION`
   file; the plugin core reads no version file. `VERSION_FILE`, `parseVersionFile`,
   `checkCommitVersion`, `checkPreMergeVersion`, `checkVersionBump`, `checkPreCommitVersion`,
   `reportInvalidVersion`, `releaseWindowMs`, the window state machine (`open`/`pending`/
   `version_pr`/`tagged`/`released`/`no_release`/`blocked`), the pre-merge version check
   (`pr_version_missing`, `versionFixEvent`) and the `releaseWindowMs` configuration/UI/docs are
   removed. The `release` workspace toggle stays; it disables starting release tasks.
2. **A release is a durable task started by an IM confirmation.** The user sends `/release` (or
   `/release status|cancel|retry`) in an IM conversation, or the IM Session calls
   `superagent_release(action="confirm"|"status"|"cancel"|"retry")`. Only a confirm computes a
   target; the command is handled by the plugin itself and answered directly, not by the
   Session. One release task per project at a time (the lock is per repository, across workspaces): an
   open task (`preparing`, `pr_open`, `verifying`, `tagged` or `paused`) refuses a new confirm.
3. **The target version is computed once and frozen from the latest Git tag to the latest base
   commit.** The commit range is the commits after the latest `vX.Y.Z` tag up to the latest
   `origin/<baseBranch>` commit. The bump level is the highest Conventional Commit category in
   the messages: breaking (`!` after the type or scope, or a `BREAKING CHANGE:` footer) is
   `major`, `feat` is `minor`, `fix`/`perf` are `patch`, everything else (or a non-conventional
   message) is `none`. No commits, `none` or a derived target tag that is already taken start
   no task and reply with the reason. Applied to the latest tag (0.0.0 when no tag exists), the
   target must be strictly higher than the latest release. The task persists the current
   version/tag, target version/tag, bump, release notes, base commit and base branch; a restart
   resumes the same target and never recomputes it.
4. **A Worker follows the project `AGENTS.md` to prepare the version PR.** The release Worker
   Run (`purpose: 'release'`, branch `release/vX.Y.Z`, its own `prompts.release`) is given the
   current version, the target version and the target tag, reads the project `AGENTS.md`
   release instructions, updates the version declarations the project requires, runs the
   release validation the project names, and opens the PR to the task's base branch. The
   plugin has no per-language adapter (Node, Go, Rust, Python, Java, Docker, Monorepo are all
   the project's concern). The Worker also writes the release notes in the PR description
   between `<!-- superagent:release-notes:start -->` and `<!-- superagent:release-notes:end -->`
   following the project `AGENTS.md` release-notes style (a generic default otherwise:
   opening paragraph, grouped user-facing entries with PR/Issue references, and a
   `Full Changelog` compare link; bilingual projects write both languages, Chinese first,
   with `[中文](#cn-vX.Y.Z) | [English](#en-vX.Y.Z)` anchors). The block is the plugin
   contract: a PR description written without it still works but gets the generated fallback.
   The prompt forbids the Worker to calculate or change the target version, create tags or
   Releases, or publish packages.
5. **The project CI validates the version files.** This repository's
   `.github/scripts/check-version.mjs` checks `package.json`/`package-lock.json` consistency on
   every PR, and on a `release/vX.Y.Z` PR requires both to equal the version encoded in the
   branch name. Ordinary PRs are no longer required to raise a version. The plugin core never
   reads `package.json`.
6. **Before tagging, the plugin verifies six things.** After a human merges the version PR the
   plugin checks (a) the version PR belongs to this task through the task's version-PR Run's
   confirmed `superagent_create_pr` receipt (same repository, PR number, target branch and
   commit), and its current head is the creation commit or a commit one of this task's own Runs
   was authorized to push (`versionPrAuthorizedHead`, recorded on a confirmed push); a
   same-named branch PR or a PR ticket attributed only by branch is never adopted and pauses
   for a human check, (b) it was merged into the task's base branch, (c) the merge SHA is known
   and the release CI of that commit is explicitly a pass. Release CI is separate from ordinary
   PR readiness: at least one valid check must explicitly succeed and every check result must
   be complete and judgeable — all-skipped (or all-neutral) is no valid CI and pauses, an
   unrecognized or missing conclusion is `unknown` and waits for a re-check, optional checks
   may skip/neutral next to a success. The old 60-second `none` timeout is gone: `none` also
   pauses, since a project that runs no CI is out of scope, (d) the base branch added no commit
   after the frozen base commit recorded at confirm time: for a normal merge the version merge
   commit's first parent is compared with the frozen base (commits of a business branch merged
   into the base branch after the confirmation, including its merge commit, are out of range),
   while a single-parent merge (squash, rebase, fast-forward) verifies its actual range
   separately (the commits in `base..<first parent>` plus the merged tree against the
   authorized PR head); any new commit pauses the task and requires a new confirmation instead
   of being published under the frozen target, and an unprovable range pauses too, (e) the
   target tag is not already taken by another commit and the target is above the latest tag,
   and (f) before every Release write the remote tag is read again — a missing, unreadable or
   moved tag pauses and is never recreated or moved. Any failure pauses the task with its
   reason: the target is never auto-incremented. A paused task resumes the same frozen target
   through `/release retry`, which re-checks CI, the merge range and the remote tag; the
   release switch (`release: false`) is re-checked by retry and before every external write,
   not only by request and tick.
   CI repair: a `pr_check_failed` event for the version PR's current head is taken over by
   the release task, not by the Router (release PRs are not admitted as work). It schedules
   one repair Run (`purpose: 'release'`, `repair: true`) on the same task, branch and
   worktree; the same failure event is never scheduled twice, and a failure for an older head
   or an unauthorized head is ignored or pauses. The repair Run pushes with `superagent_push`
   (recording the authorized head) and never creates a second PR.
   In-flight creation: while the original Run's `superagent_create_pr` remains `intent`, the
   task waits for the receipt instead of pausing on a PR list that may be incomplete; a
   retry/restart first reconciles that intent/receipt and adopts a matching PR (repository,
   branch, base and head commit), and only starts a new Worker Run when the original Run is
   proven not to have created the PR.
   Recovery after cancellation: a new confirmation of the same version never claims an old
   merged PR by branch name. If the old task's creation receipt (and authorized head) prove
   it, the new task records `recoveredFromTaskId` and resumes verification of that merged PR;
   an unprovable historical merged PR does not block the new task, which starts a fresh
   Worker.
   Tag-creation uncertainty: when `createTag` fails with an unknown outcome the task stays
   pending a remote check. The next tick or a cancel reads the remote tag: at the verified
   merge SHA the task is restored to `tagged` and finishes the Release without a second tag
   or Release; an unreadable remote keeps the pending state; a tag on another commit pauses
   as a conflict. An existing tag is never moved.
   Cancellation: a task that has not created its own tag may be ended by `/release cancel`,
   keeping its error record, releasing the project lock, and stopping its queued/running Worker
   Runs (queued Runs are cancelled, running Workers interrupted; Worker push/create-PR re-check
   the task state and refuse a cancelled task). A pending tag-creation check is resolved
   against the remote tag first (see above), so a lost response never leaves a tag without its
   Release. A paused verification — including a target-tag conflict — may therefore be ended
   without moving the existing tag; a task that created its tag (`tagged`/`released`) cannot be
   cancelled. Only a verified commit is tagged `vX.Y.Z` and given a platform Release titled
   `Release vX.Y.Z`.
   Release notes source and fallback: the version PR description is read from the forge
   (`viewPr`) on every verification path — after the merge and before the tag, including a
   retry, a restart and a `recoveredFromTaskId` recovery — and the block between the markers
   becomes the task's notes used verbatim by the Release (the markers are stripped, the first
   complete block wins). The notes generated at confirm time from the commit titles stay on
   the task as the fallback; when the current PR description has no block, an unclosed block
   or a blank block the release is not blocked, the generated notes are used and the fallback
   is logged and recorded on the task (`notesSource: 'commits'`, `notesFallback: true`). A
   retry or recovery re-reads the current PR description, so an edit made before the merge is
   reflected and stale notes are never copied forward. A CI repair Run still opens no new PR:
   the block is always read from the existing version PR's current description. `releaseNotes`
   (tag heading plus commit subjects) remains the deterministic fallback generator.
7. **The ForgePort reports CI for a commit.** Each platform adapter gains
   `commitCiState(repo, sha)` (GitHub check-runs + combined status, GitLab pipeline jobs,
   Gitea combined status with individual statuses, Gitee check-runs), so the pre-tag verification
   does not depend on a PR check. The strict release classifiers (`classifyReleaseChecks`,
   `githubReleaseCommitCiState`, etc.) are separate from ordinary PR readiness
   (`classifyChecks`, `isReadyForMerge`), which stays lenient. A failed, partial or malformed
   read is `unknown`, never "passed": GitHub requires both endpoints to return valid complete
   payloads (paginated), Gitee requires `total_count` to match the returned check runs, and
   Gitea requires the individual status list.
8. **Project identity is the lock identity.** The release lock (one task per project) and the
   in-process serialization queue use the same identity — forge, host and repository — so two
   workspaces bound to the same project serialize their confirms, ticks, retries and cancels,
   and create one task and one Worker Run.
9. **npm publishes only from an official version tag.** A push to `main` only runs the checks;
   a `vX.Y.Z` tag push runs the publish job, and `.github/scripts/check-version.mjs` requires
   the tag, `package.json` and the lockfile root package version to agree before publishing.
   The workflow filename `ci.yml` is kept so the npm Trusted Publisher configuration still
   matches.
10. **The plugin's own update check reads `package.json`, not `VERSION`.** The remote version
   comes from `package.json` (falling back to the tag); lockfile and registry version reads
   stay.

## Consequences

- A docs or refactor PR no longer touches a version file and no longer waits for a version
  gate; a PR's merge alone never triggers a release. A release starts only when a user confirms
  it in IM, and one release can cover several merged PRs.
- The plugin has no language knowledge: it computes the target and tags the verified merge
  commit; the project owns its version files, release checks and publication.
- `releaseWindowMs` and the window state machine are gone from config, the panel, code and
  docs. The durable `release_tasks` table replaces the `releases` table; old release records
  and old tags/Releases stay untouched.
- A merge commit whose CI fails, is pending, has no CI result or cannot be read completely, a
  taken or moved tag, a same-name branch PR without a creation receipt, new business commits
  merged after the confirmed base (whichever merge style landed them), or a version PR merged
  from another branch all pause the task with a reason instead of guessing a new version.
- A failed version PR CI is repaired by the release task itself, one repair Run per failure
  event on the same branch and worktree; a lost tag-creation response is resolved against the
  remote tag before the task can be cancelled, so a tag never exists without its Release and
  is never created twice.
- Cancelling a release task stops its Worker and releases the project lock, so a tag conflict
  never pins the project's release lock forever; a cancelled task's history no longer blocks a
  new confirmation of the same version.
- The release path needs one more merge (the version PR) for any bump; a project with no
  version file (Go tags) gets a version PR that only follows its `AGENTS.md` release check
  (or none) before the plugin tags the merge commit.
