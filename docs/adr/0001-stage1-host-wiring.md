# ADR 0001 — Stage 1 host wiring decisions

Date: 2026-12-19 · Status: accepted · Stage: 1 (single platform end-to-end)

Amended in part by ADR 0043 (2026-12-31): decision 9's one storage domain is now
this plugin's own SQLite record store under the Harness home, not a Host storage
unit — the decision that all business state lives in one place still holds.

## Context

Stage 0 validated the DSH 0.3.0-rc.1 host surfaces. Stage 1 runs one platform end-to-end: DingTalk bot → IM-triggered temporary Session → Issue → admission → Run → Worker → GitHub PR → review → new Worker on the same branch → human merge.

## Decisions

1. **Sessions for Runs are owned by the plugin.** Each Run calls `ctx.agents.create({ sessionId: 新的 id, setup })` and keeps the `AgentHandle` so it can `dispose()` the Session at the end of the Run. This is the only host path that releases a Session; the preset is mounted in `setup`.
2. **Working directory is moved, not re-created.** The Worker is created with the workspace path as `meta.cwd`, then `ctx.workingDirectory.set(agent, worktreePath)` moves it into the plugin-managed worktree. Header cwd and workspace membership stay unchanged.
3. **Worktrees are plugin-managed.** `git worktree add .worktrees/<slug> -b <branch>` run through `ctx.subprocess`; `.worktrees/` is excluded via the local `.git/info/exclude`; no reuse of `dsh-experimental-worktree` (its default layout and auto-reclaim conflict with the requirements).
4. **Business success is the Worker's report tool, not turn end.** `superagent_report` is the structured result; `turn/end` is recorded as evidence only. No report → Run `unverified`.
5. **PR provenance is the CallIntent ledger, or a work Run's branch.** `superagent_create_pr` writes a CallIntent before calling GitHub; a confirmed receipt matches the PR. Updated 2026-12-20: a Worker may also open its PR with the platform CLI (`gh pr create`), so a PR whose `headRef` equals the `branch` of a work Run in the workspace is internal too — the PR ticket gets `source: { kind: 'run', runId }`, `branch`/`worktreeId`, and an `implements` link to the Issue Ticket (ADR 0006). Branch name alone still never proves internal without a matching Run, and the PR author/body are never used.
6. **No command or tool restrictions (updated 2026-12-20).** The `tools/pre-execute` guard is gone: a Worker may `git push`, `git merge`, `git rebase` and call any platform CLI; `superagent_push`/`superagent_create_pr` remain available but are not required. Merging is left to a human by convention and prompt text only. See ADR 0006.
7. **IM-triggered Session has the full tool set (updated 2026-12-20).** `tools.restrict` is no longer used; it answers IM messages and creates issues, and what it should do is stated by the configurable `prompts.im` (originally `prompts.main`; issue #107 removed the legacy key).
8. **IM inbound is ACK-first.** The DingTalk Stream callback ACKs synchronously with the frame's `headers.messageId`, then normalizes and queues the message; durable dedupe is a persisted inbound record keyed by platform/bot/messageId.
9. **All business state lives in one storage domain** (`workspace_superagent`, zod schemas): bindings, bots, tickets, runs, events, worktrees, outbox, call intents, inbound queue.
   Update 2026-12-31: the domain is the plugin's own SQLite database
   (`<Harness home>/storages/workspace_superagent/superagent.db`, one table per
   record kind, one row per record); the Host storage service is no longer
   injected (ADR 0043).
10. **Retry limit** is enforced by admission (`failed` count vs `retryLimit`) and the ticket moves to `needs_human`; no automatic loop beyond it.

## Consequences

- Session logs are not a business record; everything needed for recovery or audit is in the storage domain.
- Stage 2 can add external-PR read-only review, worktree reclamation, crash recovery re-checks and multi-platform adapters without changing the core model.
