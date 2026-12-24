# ADR 0016 — One temporary Session lifecycle selected by trigger

Date: 2026-12-22 · Status: accepted (trigger naming, per-task timeouts and legacy key compatibility superseded by issue #107) · Stage: Session lifecycle and prompts (issue #77)
Amends: ADR 0014; supersedes the prompt-key and Main-Session naming parts of ADR 0006 and ADR 0014

> **Update (2026-12-24, issue #122):** decision 2's "one fresh Session per IM message" is superseded by ADR 0023: one IM conversation keeps one long-lived Session resumed per message (see that ADR for the lifecycle details).
>
> **Update (2026-12-24, issue #142):** decision 5's "Messages of one IM conversation still run serially in fresh Sessions" is superseded by ADR 0023 as amended: one IM conversation keeps one Session, and a newer message interrupts the running turn instead of queuing behind it.
>
> **Update (2026-12-23, issue #107):** there is one Session concept only. The trigger type names (`im` / `worker` / `review`) are no longer Session types, the separate per-task timeouts and legacy prompt/timeout key reading and migration were removed, and every Session uses the workspace `sessionTimeoutMs` (default 24 hours). `prompts.worker` / `prompts.review` / `prompts.im` remain task instructions.

## Context

After ADR 0014 the plugin had two independent Session paths:

- `startInboundSession` in the service created, delivered, timed out and disposed the temporary
  Session for one IM message, tracked it in `activeMains`, and rendered `prompts.main`.
- `runner.execute` in the runner did the same for a worker or review Run, tracked it by
  `runner.runOfSession`, joined Workspace membership, and rendered `prompts.worker` /
  `prompts.review`.

`workspaceOfSession` returned a `role: 'main' | 'worker'` branch and `toolCreateIssue` tested
`role === 'main'`. The two lifecycles drifted: graceful timeout handling and disposal lived in
different places, and every trigger was described as a "Main Session" or "Worker" role rather
than by what had started it.

## Decision

1. **Every plugin-owned temporary Session uses one lifecycle.** `lib/core/session-lifecycle.js`
   creates the owned Session (`ctx.agents.create`), registers it, joins Workspace membership
   after the first `turn/start`, runs trigger-specific preparation, delivers exactly one prompt, waits for
   `turn/end` (a timeout cancels the turn and releases after a grace period), runs the
   after-turn hook, drains derived subagent Sessions and disposes the Session. The trigger only
   parameterizes prompt, source kind, timeout and
   trigger hooks; no caller implements its own create/wait/dispose sequence.
2. **Triggers are `im`, `worker` and `review`.** They select `prompts.im`, `prompts.worker`
   and `prompts.review` respectively. A Session answering an IM message is still one fresh Session per
   IM message with plugin-recorded conversation history; ticket and PR triggers still own a
   Run, Ticket and worktree. The IM trigger does not put messages into the Run model.
3. **One Session registry.** `sessionId → { binding, inboundKey?, run?, agent, done }`
   replaces the separate `activeMains` map and `runner.runOfSession` lookup. Tools resolve the
   calling Session from the registry and decide by capability: a Session answering an IM
   message carries the `inboundKey` used for issue attribution, while `superagent_report`,
   `superagent_push`, `superagent_create_pr` and `superagent_comment` require the active Run
   of a work or review Run's Session. There is no `role: 'main'` branch.
4. **Existing configuration was migrated at the time (later removed).** At this ADR's time
   the legacy IM prompt key was shown under the IM prompt and migrated to `prompts.im` on
   save, and a legacy timeout key was read as a fallback for the top-level
   `sessionTimeoutMs`. Issue #107 removed all of that compatibility reading and migration,
   the top-level timeout and the workspace per-task timeout; the single Session timeout is
   now the workspace `sessionTimeoutMs` (default 24 hours) and the legacy keys are no
   longer read.
5. **Queues and membership keep their meaning.** Messages of one IM conversation still run
   serially in fresh Sessions; ticket and branch locks remain unchanged. An IM-triggered Session
   joins its Workspace after its first `turn/start` like a work or review Run's Session, so it is
   listed in the Workspace but is never a blank "New Session" reuse target (ADR 0010).

## Consequences

- A new trigger only selects a prompt, source, timeout and hooks; it reuses the same lifecycle
  and registry, and the timeout/dispose path behaves the same for IM, worker and review.
- Retrying or disposing any Session is uniform: derived subagents are drained, the Session is
  registered for the whole turn, and its registry entry disappears after disposal.
- The `Main Session` concept and `activeMainSessions` status no longer exist; the status count
  is `activeSessions` (all plugin Sessions together).
- The legacy prompt/timeout keys were later removed by issue #107 and are no longer read;
  operators keeping them get no effect from them.
