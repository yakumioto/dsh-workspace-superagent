# ADR 0017 — Sync the base branch before Runs and IM Sessions without touching the user's checkout

Date: 2026-12-22 · Status: accepted · Stage: base branch sync (issue #81)
Amended by: ADR 0018 (base snapshots are reclaimed after their last IM Session is disposed)
Amended by: ADR 0019 (2026-12-23, issue #98 — an open internal PR behind its base branch gets
the latest base merged by a Worker Run, not only when a conflict is reported)

## Context

A work Run's worktree was created from `git rev-parse HEAD` of the user's local
checkout, and the plugin never fetched the base branch. A checkout behind the remote
base produced Pull Requests based on stale code. The temporary IM Session also runs
with the user's checkout as its cwd, so questions about recently merged base changes
were answered from stale files, and Issues could be based on them.

The user's checkout must not be modified: it is their development directory, may hold
uncommitted changes and may be on another branch. `pull`, `checkout` and `reset` are
therefore never run against it.

## Decision

1. **Fetch, never pull.** Before a work Run prepares its worktree, the plugin runs
   `git fetch origin <baseBranch>` through the workspace proxy. A new branch's
   `baseCommit` is the resolved `origin/<baseBranch>` commit and is stored on the Run
   and the Worktree. An existing branch worktree is fetched as well, so the Worker can
   merge the latest base; the Worker prompt states `origin/<baseBranch>` and the
   worktree base commit, and the default Worker prompt asks the Worker to merge when its
   base is older (operators can change that prompt).
2. **An explicit failure fallback.** A failed fetch is logged (`base sync: ... falling
   back to local HEAD ...`) and falls back to local `HEAD`. The outcome is recorded as
   `baseSync` (`ok`, `source`, `commit`, `error`, `fetchedAt`) on the Run and the
   Worktree and stated in the Worker prompt. A failed fetch is never silently treated
   as a successful sync.
3. **One shared fetch per workspace.** Concurrent fetches for one workspace share one
   in-flight promise, so parallel Runs and IM Sessions cannot race on the shared
   `.git`. Work Runs always request a fresh fetch; the IM path may reuse the last
   result for 60 seconds.
4. **IM Sessions use a snapshot worktree (option a).** The Session cwd stays
   the workspace path, so the Workspace membership rules remain unchanged. The prompt
   also points at a detached worktree checked out at `origin/<baseBranch>` under
   `.worktrees/base-<shortsha>` and states the ahead/behind relation between the
   workspace local `HEAD` and `origin/<baseBranch>`. Snapshot paths are
   content-addressed by commit: refreshing to a newer base creates a new tree and
   leaves an older snapshot readable by a live Session. Snapshot refresh is serialized
   per workspace with a lock. The snapshot is read-only by prompt convention, not
   enforced: Sessions run with full access, but the default IM prompt tells them to
   read files there and not edit code. On failure the prompt distinguishes a failed
   fetch from a failed snapshot creation and states that the workspace may be out of
   date.
5. **The user's working tree is never modified.** The plugin only updates
   remote-tracking refs, writes under `.worktrees/` (excluded through
   `.git/info/exclude`) and adds `git worktree` metadata.

Option b (using the snapshot worktree as the Session cwd) was rejected because the
Session header cwd would no longer equal the workspace path, breaking the Workspace
membership rule.

## Consequences

- A work Run branching from an outdated local checkout still starts from the latest
  remote base and records that base commit.
- A fetch failure degrades to the old behaviour (local `HEAD`) rather than blocking
  the Run, but the degradation is visible in the log, the Run/Worktree records and the
  prompt.
- IM Sessions answer from a fresh snapshot without changing their cwd or their
  Workspace membership.
- Base snapshots are reclaimed once every IM Session reading them has been
  disposed (ADR 0018); a snapshot that is still held by a live IM Session is never
  removed, so the content-addressed snapshot rule is preserved without
  accumulation under `.worktrees/`.
- "Read-only snapshot" describes how the Session is told to use the tree; it is not
  a technical restriction, because every Session runs with full access.
- Fetching updates only `origin/<baseBranch>`; the user's checked-out branch, index
  and working tree keep their state.
