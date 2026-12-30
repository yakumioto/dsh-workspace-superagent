# ADR 0036 — An Epic Issue orchestrates its own sub Issues

Date: 2026-12-30 · Status: accepted · Stage: Epic orchestration (issue #215)

Amends: ADR 0002 (an observed merge or close is no longer the only way a branch
reaches its end: an Epic Session merges its own sub PRs), ADR 0018 (Epic and sub
branches get their own lifecycle end), ADR 0019 (a sub PR's base branch is the
Epic branch, and it is repaired by the same base-sync flow)

See ADR 0023 on the long-lived IM conversation Session — an Epic Session is
resumed exactly the same way — and ADR 0028 on one-off tasks.

## Context

The plugin turns one Issue into one branch, one Run at a time, and one PR that a
human merges. That works for a bounded change. It does not work for a request
that is genuinely several changes: the Worker either produces one oversized PR
that nobody can review, or the human has to split the Issue by hand, create the
sub Issues, decide the order, keep the branches in step and merge them one by
one. Every part of that is mechanical, and none of it is recorded anywhere.

What is missing is a level between "an Issue" and "a Run": a durable plan of
several Issues, with dependencies and an executor that never forgets what is
left. The pieces this needs already exist and should be reused rather than
replaced — the Ticket/Run model, the branch and worktree lifecycle, the
readiness facts (`isReadyForMerge`, conflicts, behind-base, CI) and the
long-lived Session that ADR 0023 introduced for IM conversations.

Two existing rules are in the way and have to be narrowed rather than deleted.
"Merging is left to a human" is written into the Worker prompts, `GLOSSARY.md`
and ADR 0002; it protects the project's own branches. "One Issue, one branch" is
what makes worktree reclamation and PR attribution sound; it cannot be bent into
"one branch carries many Issues".

Three things must not be invented: a platform-native parent/child Issue
mechanism (GitHub sub-issues and task lists, GitLab epics and Gitea/Gitee
equivalents do not exist uniformly across the four supported platforms, and the
plugin targets all four), a second concurrency model, or a second Session type.

## Decision

1. **An Epic is an ordinary Issue whose Worker declares a plan.** The plan is
   submitted with the new tool `superagent_epic_plan(subs)` from a Run of that
   Issue; that call is the whole identification mechanism. There is no
   `epic` label, no marker in the Issue body, no new Issue kind and no platform
   sub-issue feature. The plan entries are ordinary platform Issues, created by
   the same tool through `ForgePort.createIssue`, each one a normal Ticket that
   the normal admission and Worker path already knows how to develop.

2. **The plan is durable state and is the schedule.** A new `epics` table holds
   one row per Epic: the Epic's ticket, number, repository, branch, base branch,
   state, session id, own PR, and its `subs` — each with `key`, title, body,
   `dependsOn`, `state`, `attempts`, the sub Ticket and PR, its reviewed head and
   its review verdict. Every scheduling decision is a pure function of that row
   (`lib/core/epic.js`: `planFromInput`, `topologicalOrder`, `depState`,
   `dispatchableSubs`, `pendingReviewSubs`, `epicTurnNeeded`, `epicSettled`,
   `applyPlan` / `applySubRun` / `applySubResult` / `applyReview` /
   `markMerged` / `reworkSub` / `abandonSub`). Nothing about an Epic lives in
   memory, so a restart is a non-event: the next tick recomputes the schedule
   from the stored plan.

3. **The plan validates itself before anything is created.** Keys are short
   labels (`01`, `02`) that also name dependency edges; a plan with a duplicate
   key, an unknown dependency, a self edge, a cycle or more than 50 entries is
   rejected before a single Issue exists. Dependencies are declared by key and
   may point at an entry defined later, so the Worker writes its plan in
   reading order rather than in dependency order.

4. **The branch shape is the existing shape, one level deeper.** The Epic Issue
   keeps its natural branch `agent/issue-<epicNumber>` and its PR targets the
   project base branch. Each sub Issue keeps its natural branch
   `agent/issue-<subNumber>`, but that branch is cut from the **Epic branch**,
   not from the project base branch (`worktrees.ensure` gains a `baseBranch`
   option), and its PR targets the **Epic branch**. So the sub PRs compose onto
   one integration branch, and the Epic's own PR is the single change a human
   sees.

5. **A sub PR's base is decided by the plugin, not by the Worker.** A Run of a
   sub Issue gets the Epic branch as its default target in
   `superagent_create_pr`, and a call that names any other base is rejected.
   The existing `expectedExternal.base` provenance already records it. This is
   what makes "merged into the Epic branch" a fact the plugin can check rather
   than a promise the Worker made in a prompt.

6. **The Epic Session is a long-lived Session resumed once per turn.** The
   `sessionId` is created with the Epic and stored on it; every Epic turn is a
   Run with `purpose: 'epic'` that resumes that same Session, the way an IM
   conversation Session is resumed between messages. No new Session type, no new
   lifecycle, no special casing in the session launcher: the Epic turn is an
   ordinary Run whose prompt key is `epic` and whose prompt section is
   `epicPromptSection`.

7. **A tick, not an event, drives the schedule.** `epicTick` runs on the
   existing readiness cadence and does exactly two things per Epic: dispatch the
   next Epic turn when `epicTurnNeeded` names one and no Epic Run is active, and
   dispatch a Run for every `dispatchableSubs` entry that has no active Run. Sub
   Runs are ordinary queued work Runs on their own Ticket and their own branch,
   so `maxConcurrency`, the Ticket lock and the branch lock apply unchanged and
   independent subs really do run in parallel. A finished Run does not need to
   wake the schedule; the next tick sees the new state.

8. **The Epic Session reviews every sub PR before it merges it.** It records one
   verdict per sub (`passed` / `changes_requested`) with
   `superagent_epic_review(key, verdict, summary)`, and the plugin posts that
   conclusion as one comment on the sub PR so the review is visible where the
   code is. The verdict is bound to the reviewed head: a later push invalidates
   it, and a stale verdict can never merge a newer commit.

9. **The plugin merges a sub PR through the platform's merge API.** A new
   `ForgePort.mergePr(repo, number, { method = 'merge' })` is added to all four
   adapters and is called by `superagent_epic_merge(key)`; only `'merge'` is
   used, so the sub commits survive on the Epic branch and its history stays
   readable. A local `git merge` inside the Epic worktree was rejected: it would
   write the Epic branch behind the sub PR's back, leave the sub PR open forever
   with no merge commit, and make readiness (CI, conflicts, behind-base) report
   on a branch whose real content came from somewhere the platform never saw.
   Through the API the PR record, its discussion and its reviews stay
   authoritative, and the existing lifecycle still reclaims the sub worktree
   only after its PR is merged.

10. **The merge runs only through the gates, and each gate is a platform fact.**
    `canMergeSub` requires the sub to be `awaiting_review`, its recorded review
    to be `passed` for the current head, and `isReadyForMerge` to accept the
    facts `viewPr` returns (open, not a draft, no conflict, CI pass or none).
    An unreadable fact is never treated as a pass.

11. **"Merging is left to a human" becomes "merging into a base branch is left
    to a human".** The plugin merges only into an Epic integration branch, and
    only PRs of that Epic's own sub Issues. The Epic's own PR to the project base
    branch is merged by a human exactly as before, and the prompts, the
    `GLOSSARY.md` entries and ADR 0002 are amended to say this instead of the old
    absolute.

12. **A failure is a decision, and only the Epic Session makes it.** A sub Run
    that fails, or a review that requests changes, moves the sub to `rework`;
    the Epic Session then either reworks it (`superagent_epic_sub(key, 'rework')`,
    which continues on the same sub branch and PR) or abandons it
    (`'abandon'`). The retry cap is `DEFAULT_EPIC_MAX_ATTEMPTS = 3` rounds per
    sub; the round that reaches it leaves the sub `blocked` and moves the Epic to
    `needs_human` with the reason recorded. Abandoning or blocking a sub blocks
    its transitive dependents and nothing else — every independent sub keeps
    running.

13. **A conflicting or behind sub PR is repaired by the existing flows.** A sub
    PR's base is the Epic branch, and the readiness poll already treats a PR
    behind its base as a `pr_base_sync` work and a conflicting PR as
    `pr_conflict_detected` work on the PR branch; the Worker merges the latest
    Epic branch into the sub branch. Nothing new is needed, and a repair that
    keeps failing lands back in decision 12.

14. **The Epic ends when its own PR reaches the project base branch.** A
    `pr_merged` event on the Epic Ticket marks the Epic `done`. A `pr_closed`
    event marks it `cancelled`: no further sub is dispatched, every sub in
    flight is allowed to finish, and the sub branches are left in place (their
    commits are the record of the abandoned attempt). Sub Issues are not
    closed by the plugin: a closing keyword does not fire on a non-default base
    branch, and the Epic PR lists them instead.

15. **An interrupted Epic turn follows the existing recovery rule.** A Run
    interrupted by a planned plugin reload resumes on the next tick as a new
    Epic turn of the same Session; a crash-interrupted, failed or unverified one
    moves the Epic to `needs_human`, because an unconfirmed external action (a
    created Issue, a merge) must be looked at by a human before anything retries.

16. **Progress is read from durable state, in both places it is needed.** The
    admin `status()` reply gains an `epics` list — Epic state, its own PR and a
    per-sub row with dependencies, state, attempts and PR — which the control
    panel renders as its own section, and `superagent_get_ticket` includes the
    Epic section for an Epic or sub Issue, so an IM conversation can answer
    "how far is it" from the same facts.

## Consequences

- A human's job shrinks to two decisions per Epic: confirm the requirement when
  the Epic Issue is created, and merge one PR at the end.
- The plan is re-declarable while nothing has started: calling
  `superagent_epic_plan` again replaces the plan but refuses to drop a sub that
  has already run, so a Worker cannot quietly lose work by re-planning.
- Sub Issues stay open after their PR is merged, since no platform closes an
  Issue from a PR whose base is not the default branch. The Epic record and the
  panel are the truth about which subs are done; a human may close them, and the
  Epic's own PR lists them.
- The Epic branch is written from two directions: sub merges through the platform
  API, and the Epic Session's own commits (for example a change that belongs to
  no sub). Nothing serializes those two against each other beyond "one Epic turn
  at a time", so an Epic turn that pushes while a sub merge lands is a genuine
  race; the retry is a base sync of the Epic branch, not a rollback.
- `mergePr` is a new write capability on all four platforms, which means four
  new adapter paths and their tests. Gitea and Gitee compute mergeability
  asynchronously, so a merge attempted immediately after a push can be refused as
  "not mergeable"; the next tick retries once the platform has caught up.
- Abandoned sub branches are kept, so a long-lived Epic accumulates branches that
  a human should remove. Worktrees are still reclaimed by the existing rules.
- The retry cap is a fixed 3 rounds per sub and is not configurable; an Epic that
  needs more rework moves to `needs_human`, where a human can rework it explicitly.
- Nothing limits the number of Epics per workspace or the total number of sub
  Runs beyond the existing `maxConcurrency`, so a very large plan still runs at
  the workspace's normal width.
