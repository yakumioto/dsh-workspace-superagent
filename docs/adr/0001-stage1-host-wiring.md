# ADR 0001 — Stage 1 host wiring decisions

Date: 2026-12-19 · Status: accepted · Stage: 1 (single platform end-to-end)

## Context

Stage 0 validated the DSH 0.3.0-rc.1 host surfaces. Stage 1 runs one platform end-to-end: DingTalk bot → Main Session → Issue → admission → Run → Worker → GitHub PR → review → new Worker on the same branch → human merge.

## Decisions

1. **Worker Sessions are owned by the plugin.** Each Run calls `ctx.agents.create({ sessionId: 新的 id, setup })` and keeps the `AgentHandle` so it can `dispose()` the Session at the end of the Run. This is the only host path that releases a Session; the preset is mounted in `setup`.
2. **Working directory is moved, not re-created.** The Worker is created with the workspace path as `meta.cwd`, then `ctx.workingDirectory.set(agent, worktreePath)` moves it into the plugin-managed worktree. Header cwd and workspace membership stay unchanged.
3. **Worktrees are plugin-managed.** `git worktree add .worktrees/<slug> -b <branch>` run through `ctx.subprocess`; `.worktrees/` is excluded via the local `.git/info/exclude`; no reuse of `dsh-experimental-worktree` (its default layout and auto-reclaim conflict with the requirements).
4. **Business success is the Worker's report tool, not turn end.** `superagent_report` is the structured result; `turn/end` is recorded as evidence only. No report → Run `unverified`.
5. **PR provenance is the CallIntent ledger.** `superagent_create_pr` writes a CallIntent before calling GitHub; the resulting PR ticket's `source.kind === 'run'` comes from that record, never from the PR author or branch name.
6. **Push and PR creation are plugin tools.** The Worker's `bash` is denied `git push`, `git merge`, `git rebase` and `gh pr create` by `tools/pre-execute`; `superagent_push` pushes the Run branch through the plugin, and merges stay with a human.
7. **Main Session is restricted to read + plugin tools.** `tools.restrict({ deny: [write/edit/apply_patch/bash, subagent/workflow, scheduling, goal creation, report/PR/push tools] })`; it answers IM messages and creates issues only.
8. **IM inbound is ACK-first.** The DingTalk Stream callback ACKs synchronously with the frame's `headers.messageId`, then normalizes and queues the message; durable dedupe is a persisted inbound record keyed by platform/bot/messageId.
9. **All business state lives in one storage domain** (`workspace_superagent`, zod schemas): bindings, bots, tickets, runs, events, worktrees, outbox, call intents, inbound queue.
10. **Retry limit** is enforced by admission (`failed` count vs `retryLimit`) and the ticket moves to `needs_human`; no automatic loop beyond it.

## Consequences

- Session logs are not a business record; everything needed for recovery or audit is in the storage domain.
- Stage 2 can add external-PR read-only review, worktree reclamation, crash recovery re-checks and multi-platform adapters without changing the core model.
