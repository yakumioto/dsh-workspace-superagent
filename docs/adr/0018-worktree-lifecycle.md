# ADR 0018 — Every plugin-managed worktree has a lifecycle end

Date: 2026-12-22 · Status: accepted · Stage: worktree lifecycle (issue #94)
Amends: ADR 0002 §8 (worktree reclamation), ADR 0012, ADR 0017
Amended by issue #174 (2026-12-27): the release worktree is keyed by the fixed
`release/<baseBranch>` branch (directory `release-<baseBranch>`), so its slug is no longer
`release-vX.Y.Z`; the old name is still recognised as plugin-managed for the sweep.

## Context

Plugin-created directories under `<project>/.worktrees/` accumulated forever:

- base snapshots were skipped by the reclaim sweep (`baseSnapshot` records),
  and older `base-<sha>` records without the flag stopped at "branch is not
  delivered";
- an Issue/PR closed without a merge, or a release version PR closed unmerged
  (`release/v0.16.1`), stopped at "branch is not delivered (no merged PR)";
- a worktree once marked `unknown — a live Session still points at this
  directory` stayed there after that Session disappeared.

The reconciliation (issue #94) asked that every plugin directory have a defined
lifecycle end and that legacy leftovers be cleaned by the periodic sweep, while
keeping the safety rules (no dirty tree, no live Session, no `--force`,
`git worktree prune` first).

## Decision

1. **The lifecycle end of each kind is explicit.**
   - **Base snapshot** (`.worktrees/base-<sha>`): held by each IM Session reading
     it (the Session cwd is the workspace path, so `workingDirectory` alone
     cannot identify the reader). The Session releases its hold when the
     lifecycle settles after dispose; the snapshot is reclaimed once no hold
     remains. Legacy snapshot records without the `baseSnapshot` flag are
     recognised by their detached `base-<sha>` path.
   - **Review worktree**: reclaimed when the reviewed PR is merged or closed.
   - **Release worktree** (`release/<baseBranch>`): reclaimed when the release PR is
     closed unmerged, or when no release PR is open and no release record for
     that branch is still in flight (`pending`/`version_pr`/`tagged`).
   - **Worker worktree**: reclaimed when the branch is delivered (merged PR), or
     when its PR is closed unmerged or its own Issue is closed. A failed or
     unpublished branch whose ticket is still open keeps its scene for
     `WORKTREE_RETENTION_MS` (7 days from the last ended Run) so a retry or a
     human can recover/inspect it; after that window it is reclaimed because no
     further recovery is expected. The branch ref is never deleted, so committed
     work (pushed or not) is never lost; "pushed vs unpublished" is therefore
     not a separate criterion: only the directory (the working tree) is
     disposable, and an uncommitted change keeps the directory indefinitely
     (the clean check stays a hard precondition).
2. **Safety rules are unchanged.** No queued/running Run, no live Session (other
   than a subagent) pointing at the path and no remaining snapshot hold, clean
   tree, no open dependent ticket; `git worktree remove` without `--force`
   after `git worktree prune`.
3. **Legacy directories are adopted, not manually removed.** Each sweep first
   runs `git worktree prune`, then gives a durable record to any directory
   under the configured worktree root that has a git registration but no
   record (crash between `add` and record, or pre-flag snapshots). Its
   `createdAt` is the directory mtime, so a long-abandoned directory can end
   its retention window at once. A record whose directory is missing is
   marked `reclaimed` rather than staying `unknown`.
4. **The `reclaimWorktrees` policy still gates automatic reclaim.**

## Consequences

- A clean `.worktrees/` after the upgrade: the next periodic sweep reclaims base
  snapshots, unmerged-closed Issue/release trees, and old `unknown` records
  with no live Session.
- A failed, unpublished worktree is not instantly deleted; it is kept for 7 days
  as a recovery window, then reclaimed (the branch stays available).
- A shared base snapshot survives until the last IM Session holding it
  disposes; the content-addressed snapshot rule is preserved.
- A dirty tree is never reclaimed automatically.
