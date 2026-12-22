# ADR 0008 — The Main Session is not a Workspace member

Date: 2026-12-20 · Status: superseded by ADR 0010, ADR 0014 and ADR 0016 · Stage: Main Session lifecycle

> **Superseded (2026-12-22, issue #71):** the resident Main Session was replaced by a temporary Session per IM message; see ADR 0014. The Main Session concept itself was removed in issue #77 (ADR 0016). This record remains for the history of the blank-session takeover.

## Context

DSH's GUI "New Session" reuses the first blank (no `turn/start`), unarchived Session in the
Workspace's membership (`sessionController.create({ workspaceId })` /
`createInWorkspace`). A Main Session created by the plugin stays blank until its first IM
message, and `sessionController.create({ workspaceId })` attaches it to the Workspace. A human
clicking "New Session" then got the Main Session itself; the next IM message was delivered into
that human's GUI conversation (issue #9, workspace `85eedfff-…`, Main Session
`session-210350d5-…`).

## Decision

1. **Create the Main Session outside Workspace membership.** `createMain` calls
   `sessionController.create({ cwd: workspace.path, agentPreset })` (no `workspaceId`), so the
   Session is never attached to the Workspace ledger and is not part of the GUI's blank reuse
   pool. `cwd` is the Workspace's canonical path, so files and project rules resolve there.
2. **Detach as a repair.** `ensureMain` calls `workspace.detachSession(sessionId)` (idempotent,
   never touches the Session log) for a newly created Main Session and on every resume of a
   bound one, so bindings created before this change leave the reuse pool too.
3. **The Main Session stays resumable.** It is still found by its persisted `mainSessionId`
   (`agents.resume` / `sessionController.resolveAgent`), which does not require membership;
   recovery and IM delivery are unchanged. A Main Session appears in the GUI only as an
   ungrouped Session after it has a turn, never as a "New Session" blank.
4. **A bound Main Session taken over by a human is replaced.** On resume, if the bound Session
   log holds a `user/message` with `source.kind === 'user'` (a GUI prompt; IM and plugin
   injections use `superagent-im` / plugin kinds), that Session is left to the human and
   `ensureMain` creates a fresh dedicated Main Session and rebinds. This is the repair for a
   profile already hit by #9 (e.g. workspace `85eedfff-…`), and it also heals a Main Session a
   human somehow opened by id.
5. **No title/marker trick.** The session title is user-owned and the title service pins it
   on rename; naming the Main Session would not exclude it from blank-session reuse anyway
   (reuse tests `blank`, not title). Membership is the actual reuse gate.

## Consequences

- A Workspace's session list no longer contains the Main Session; the binding still records it.
- The Main Session is shown under Ungrouped once it has any activity; that is intended — it is
  the plugin's resident conversation, not a human draft.
- Creating with `cwd` instead of `workspaceId` requires the workspace path (`workspace.path`,
  or the binding's `workspacePath`); with neither, creation fails instead of falling back to
  `workspaceId` creation, which would reopen the reuse bug.
