# ADR 0012 — Worktree reclaim is not blocked by transient Sessions and is retried

Date: 2026-12-22 · Status: accepted · Stage: post-merge cleanup follow-up (issue #51)
Amends: ADR 0002 §8 (worktree reclamation)
Amended by: ADR 0018 (every worktree has a lifecycle end; base snapshots are reclaimed)

## Context

Worktrees of merged PRs (`issue-37`, `issue-39`, `issue-41`, `issue-47`,
`issue-49`) stayed in `.worktrees/` with state `unknown — a live Session still
points at this directory`. Two causes:

1. A Worker that spawned subagent Sessions (for example a review child) left
   those children live after the Worker's own `AgentHandle.dispose()` at Run
   end; their `workingDirectory` still pointed at the worktree, so
   `isPathInUse` always returned true.
2. Reclaim was evaluated only at Run end and on `pr_merged` / `pr_closed` /
   `issue_closed` events. Once a worktree was marked `unknown`, nothing
   re-evaluated it after the blocking Session disappeared.

## Decision

1. **Ending a Run drains its derived subagents.** A Worker's subagent tree is
   disposed before the Worker handle is disposed.
2. **A subagent Session never owns a worktree.** Reclaim ignores Sessions whose
   header marks them as subagent-origin; ordinary user and temporary Sessions still
   protect their directory.
3. **Reclaim is re-evaluated when a Session is disposed**, and a periodic
   reclaim sweep exists as a fallback so a worktree blocked once is
   reconsidered without a new Run end or event. The sweep also runs
   `git worktree prune`, adopts plugin directories that have no durable record
   and reclaims them under the rules of ADR 0018.

## Consequences

- A merged, clean worktree is reclaimed once no blocking Session remains,
  without waiting for another Run or event.
- A subagent Session cannot keep a delivered worktree retained; its stored
  log remains available.
