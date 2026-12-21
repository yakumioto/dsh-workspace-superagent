# ADR 0009 — Conflict repair via readiness poll, and a valid GitHub readiness read

Date: 2026-12-21 · Status: accepted · Stage: processed loop follow-up

## Context

Users reported that a PR with a merge conflict after a Worker pushed got no follow-up work, and
that an Issue whose PR reached "ready to merge" never received the `已处理` label.

Two independent causes were found:

1. **The GitHub readiness read always failed.** `lib/forge/github.js` `viewPr` called
   `gh pr view --json ...,merged,...`. `gh` 2.101 does not have a `merged` JSON field (it offers
   `state` and `mergedAt`) and exits non-zero with `Unknown JSON field: "merged"`. The readiness
   watcher caught the error, logged `readiness: view PR #<n> failed`, and skipped the PR, so no
   Issue ever reached `isReadyForMerge` and no `已处理` label was added. The unit tests used a
   hand-written fake `gh` response that supplied `merged`, so the defect was never exercised.
2. **A conflict was treated as "not ready" and nothing else.** The readiness watcher has facts
   `hasConflicts`, `draft`, `ciState`; a conflicting PR simply failed `isReadyForMerge` and waited
   forever. No event kind existed for "this PR conflicts now", so admission never started a
   repair Run.

The existing trigger set for an internal PR (`pr_review_submitted`, `pr_comment`,
`pr_review_comment`, `pr_check_failed`) already starts a work Run on the PR branch; a conflict is
the same class of fact.

## Decision

1. **Read merged state without the obsolete field.** GitHub `viewPr` requests
   `state,mergedAt,...,baseRefOid` and derives `merged` from `state === 'MERGED'` or `mergedAt`.
   GitLab and Gitea `viewPr` also report `baseRefOid` (`diff_refs.base_sha` / `base.sha`), so all
   three adapters expose the same facts.
2. **A conflict is a readiness fact that starts work.** `lib/core/readiness.js` adds
   `hasMergeConflict(pr)` (open, not merged, `hasConflicts === true`; `null`/unknown is not a
   conflict) and `conflictFixEvent({ repository, prTicket, facts })`, a synthetic event of kind
   `pr_conflict_detected`. The readiness poll calls `ingest` with that event for an open internal
   PR with a conflict; it also does so after the Issue is `processed`, because moving the base
   branch can make a previously mergeable PR conflict again.
3. **Dedupe by head and base, not by a clock.** The event's `providerEventId` is
   `readiness:conflict:<repo>:pr:<n>:<headSha>:<baseSha|baseRef>`. Repeated polls of the same
   conflict are router duplicates; a new head or base asks again. A conflict event for a head
   that is no longer the Ticket's head is ignored as stale, and the watcher never dispatches one
   for a head newer than the Ticket already knows.
4. **`pr_conflict_detected` is a normal PR trigger.** It is added to `PR_TRIGGERS` in
   `lib/core/ticket-logic.js` and to the pending-event reevaluation trigger set in
   `lib/core/service.js`, so a conflict that arrived while a Run was active is retried after the
   Run. The event carries a human-readable body telling the Worker to merge the base branch,
   resolve conflicts, run checks, commit and push; it keeps the Ticket's platform version so it
   does not disturb timestamp ordering, and it never overwrites the PR body.
5. **No new external side effect.** The repair Run is a normal work Run on the existing PR
   branch and worktree; the Worker reports through `superagent_report` and pushes through the
   same tools. The Issue stays out of `processed` until the PR is conflict-free.

## Consequences

- The GitHub readiness and processed-marker path works against the installed `gh` CLI; unit
  tests now parse the `--json` field list through a fake that rejects unknown fields, like the
  real CLI.
- A conflict now costs one work Run per distinct (head, base). If the resolution attempt fails
  and the head/base do not change, the same event is a duplicate and no second Run starts; a new
  base commit (for example the base branch moved again) asks again.
- A conflicting PR that never had a linked Issue is not handled by this path; the watcher still
  requires the linked Issue (as before).
- The readiness watcher now reads a PR even when its Issue is `processed`, an extra `viewPr`
  call per processed open PR per poll.
- Removing the unknown `merged` field fixes the immediate `已处理` symptom, but a deployment only
  sees the change after the plugin reloads from the updated bundle.
