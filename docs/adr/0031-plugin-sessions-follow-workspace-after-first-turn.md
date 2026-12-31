# ADR 0031 — Plugin Sessions follow their Workspace and get a title

> **Renumbered (2026-12-30, issue #233):** this record was filed as ADR 0010, a number already taken by ADR 0010 — Post-merge version tag and Release creation (added 2026-12-21, earlier the same day). It keeps its content; only the number changed.

Date: 2026-12-21 · Status: accepted (Main Session parts superseded by ADR 0014 and ADR 0016) · Stage: Session grouping and naming
Supersedes: ADR 0008

> **Main Session update (2026-12-22, issue #71):** the Main Session is now temporary per IM message and is disposed after its turn; the Main Session parts of this ADR are superseded by ADR 0014. (Its "not attached to Workspace membership" and `SuperAgent IM · <repository>` title are superseded by the issue #80 note below.) The rules below now apply to every plugin-created Session.
>
> **Trigger update (2026-12-22, issue #77):** the Main Session concept was removed; an IM-triggered temporary Session uses `prompts.im`. The Session rules below still apply.
>
> **Session concept update (2026-12-23, issue #107):** there is one Session concept; the trigger type names and per-task timeout configuration were removed. Titles stay as task labels only.
>
> **Membership update (2026-12-22, issue #80):** every temporary Session, including an IM-triggered one, now follows the deferred membership rule below and joins its Workspace after its first `turn/start`. An IM-triggered Session is titled `问答 · <message summary> · <short id>` (the short id is the first 4 hex characters of a hash of the inbound key; capped at 80 bytes with the id always kept) so per-message Sessions are distinguishable in the Workspace list.
>
> **Title update (2026-12-22, issue #95):** every plugin Session title is now `类型 · 对象 · 摘要 · 短 id`, with no plugin name: `问答 · <message summary> · <short id>` for IM, `问题 · #<n> · <issue title> · <short id>` for a work Run on an Issue, `合并 · #<n> · <PR title> · <short id>` for a work Run on a PR, `评审 · #<n> · <PR title> · <short id>` for a review and `版本 · v<X.Y.Z> · 版本同步 · <short id>` for a release version sync. The short id is the first 4 hex characters of a hash of the Run id (inbound key for IM); only the summary is truncated to fit 80 UTF-8 bytes, ending in `…`.

## Context

> **Update (2026-12-24, issue #122):** an IM conversation Session is now titled
> `问答 · <latest topic>` (no short id) and follows the conversation topic; see ADR 0023.


The plugin's temporary Sessions (for IM messages and Runs) were never Workspace members (ADR 0008),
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
   service**: `问答 · <message summary> · <short id>` for an IM-triggered
   Session, `问题 · #<n> · <issue title> · <short id>` for an Issue Worker,
   `合并 · #<n> · <PR title> · <short id>` for a PR Worker, `评审 · #<n> · <PR title> · <short id>`
   for a review and `版本 · v<X.Y.Z> · 版本同步 · <short id>` for a release version sync
   (issue #95; the summary is capped and the whole title is truncated at 80 bytes).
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
