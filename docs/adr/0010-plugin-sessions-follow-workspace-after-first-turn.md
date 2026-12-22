# ADR 0010 — Plugin Sessions follow their Workspace and get a title

Date: 2026-12-21 · Status: accepted (Main Session parts superseded by ADR 0014 and ADR 0016) · Stage: Session grouping and naming
Supersedes: ADR 0008

> **Main Session update (2026-12-22, issue #71):** the Main Session is now temporary per IM message and is disposed after its turn; the Main Session parts of this ADR are superseded by ADR 0014. (Its "not attached to Workspace membership" and `SuperAgent IM · <repository>` title are superseded by the issue #80 note below.) Worker Sessions still follow the rules below.
>
> **Trigger update (2026-12-22, issue #77):** the Main Session concept was removed; an IM-triggered temporary Session uses `prompts.im`. Worker and review Session rules below still apply.
>
> **Membership update (2026-12-22, issue #80):** every temporary Session, including an IM-triggered one, now follows the deferred membership rule below and joins its Workspace after its first `turn/start`. An IM-triggered Session is titled `SuperAgent IM · <message summary> · <short id>` (the short id is a hash of the inbound key; capped at 80 bytes with the id always kept) so per-message Sessions are distinguishable in the Workspace list.

## Context

The plugin's temporary Sessions (IM-triggered, Worker and review) were never Workspace members (ADR 0008),
so the GUI showed every one of them under "未分组" with an "未命名" title. A human
looking at a repository's Workspace could not see the plugin's conversations, and
could not tell which Issue or PR a Session belonged to.

DSH's GUI "New Session" reuses the first blank (no `turn/start`), unarchived
Session **in the Workspace's membership**. Attaching a Session at creation would
reopen that takeover (issue #9). A Session is blank only until its first turn.

## Decision

1. **A plugin Session joins its bound repository Workspace, not a separate
   "SuperAgent" Workspace.** All temporary Sessions are created with
   `meta.cwd` = the Workspace path (the Worker later moves its execution
   directory to the worktree with `workingDirectory.set`, which leaves the
   immutable SessionHeader cwd and so the `attachSession` check intact).
2. **Membership is deferred until the Session is no longer blank.** `ensureMember`
   detaches a Session that has not started a turn (keeping it out of the blank
   reuse pool) and attaches it when its first `turn/start` arrives
   (`ctx.on('session/event')`). A resumed Session that already has a turn is
   attached immediately. A Session that was already taken over by a human is
   left alone.
3. **Every plugin-owned Session gets a readable title through the host title
   service**: `SuperAgent IM · <message summary> · <short id>` for an IM-triggered
   Session (the summary is capped and the whole title is truncated at 80 bytes), and
   `WSA#<n> - <ticket title>` for an Issue Worker, `WSA!<n> - <ticket title>` for a PR Worker.
   An already-set title (for example a human's rename) is never overwritten.
4. **No separate SuperAgent Workspace.** Keeping Sessions in the repository
   Workspace preserves per-Workspace settings (DSH `workspace-settings`), gives
   one place per repository, and avoids the all-or-nothing loss of grouping if a
   dedicated Workspace is deleted.

## Consequences

- ADR 0008's detach-only model is no longer in force for Sessions that have
  started a turn; the "reuse gate" is now "blankness", enforced by attaching
  after the first turn.
- A Workspace's session list contains the plugin's Sessions, clearly titled.
- A Worker that dies before its prompt starts a turn stays out of the membership
  until the next resume; it is still reached by its persisted session id.
