# ADR 0014 — The Main Session is temporary per IM message

Date: 2026-12-22 · Status: accepted (naming and prompt parts superseded by ADR 0016; membership and title amended by issue #80) · Stage: Main Session lifecycle
Supersedes: ADR 0008 and the Main Session parts of ADR 0010 (issue #71)

> **Update (2026-12-22, issue #77):** the temporary Session lifecycle is shared by all triggers and the IM prompt key is now `prompts.im`; the Main Session concept and `role: 'main'` branch are removed. See ADR 0016. The per-message temporary Session behaviour below remains.
>
> **Update (2026-12-23, issue #107):** there is one Session concept: the trigger type names, Main Session legacy and the legacy prompt/timeout keys are removed; every Session uses the workspace `sessionTimeoutMs` (default 24 hours).
>
> **Update (2026-12-22, issue #80):** an IM-triggered temporary Session now joins its binding's Workspace membership after its first `turn/start` (never while blank, see ADR 0010), and its title carries the message summary so per-message Sessions are distinguishable in the Workspace list.
>
> **Update (2026-12-23, issue #104):** the "no automatic archive" consequence below is amended by ADR 0020: an optional `autoArchiveSessions` switch (default off) hourly archives plugin Sessions idle for more than 24 hours. Answering still only disposes the temporary Session and never archives it.
>
> **Update (2026-12-24, issue #122):** the per-message Session and the plugin-recorded "Recent conversation" history are superseded by ADR 0023: one IM conversation (Workspace × Bot × Conversation) keeps one long-lived Session, resumed per message; `prompts.im` answers in that Session's own history.

## Context

Each workspace kept one resident Main Session (`binding.mainSessionId`). It was created on
start, resumed on restart and archived/human takeover was repaired by replacing it. That
resident Session carried conversation state in its own log, but it also forced a long-lived
Session lifecycle: create/resume, blank-session reuse guards, takeover and archive repair,
and a durable `mainSessionId` on every binding.

The plugin already stores the durable conversation record: inbound messages, sent replies
in the outbox, and creation CallIntents. The Session log is not a business record.

## Decision

1. **Every IM message gets a fresh temporary Main Session.** `dispatchInbound` creates a
   Session with the workspace path as `cwd`, the binding's preset and model, delivers the
   prompt (source carries the `inboundKey`), waits for `turn/end` (with a
   timeout that cancels the turn) and disposes the Session. It joins the binding's
   Workspace membership after its first `turn/start`; until then it stays detached so a
   blank Session is never a GUI "New Session" reuse target (ADR 0010). Its title is
   `问答 · <message summary> · <short id>` (the short id is the first 4 hex characters of a
   hash of the inbound key; issue #95 unified the title format), capped at the host's
   80-byte title budget with the id always kept, so each
   message's Session is distinguishable in the Workspace list.
   `binding.mainSessionId` no longer exists.
2. **Conversation continuity is plugin-provided.** Before dispatch the plugin reads recent
   inbound messages of the same conversation (`workspace`, `botId`, `conversationId`), their
   sent outbox replies and confirmed issue-creation calls, and renders a bounded "Recent
   conversation" block after the instructions. It is labelled as plugin-recorded history,
   not user instructions; the per-message cap and the 4000-character total cap are bounded.
   The default IM prompt states that the Session is temporary.
3. **One conversation is serialized.** An in-memory queue keyed by
   `workspace|platform|botId|conversationType|conversationId` starts the next message only after the
   previous turn ends and its Session is disposed. Different conversations may run in
   parallel. While a temporary Main Session is alive, `workspaceOfSession` maps its
   Session id to the binding and the current `inboundKey` so `superagent_reply`,
   `superagent_create_issue`, `superagent_search_issues` and `superagent_get_ticket` work.
4. **Failures are bounded and observable.** A turn timeout or an error/blocked/aborted turn
   returns the inbound record to `pending` (attempts are counted, at most three) or marks
   it `dead`; a completed turn without `superagent_reply` is `dead`; a session creation
   failure releases the queue and leaves the record retryable. Startup returns orphaned
   `dispatched` records (no live temporary Session) to `pending`, or `dead` when their
   attempts are spent. `status()` exposes active Main Sessions and inbound `pending` /
   `dispatched` / `dead` counts.
5. **The configuration page no longer shows a Main Session id.** Old `mainSessionId`
   values are ignored and dropped when the binding is synced.

## Consequences

- A human's GUI Sessions are never involved in IM traffic; the deferred membership keeps a
  blank temporary Session out of the "New Session" reuse pool.
- Every IM message leaves its own titled temporary Session in the Workspace list; the
  title's message summary distinguishes them. There is no automatic archive or cleanup of
  those Sessions, and none is recorded on the binding.
- The resident create/resume/archive/takeover repair code and `mainSessionId` field are
  removed. Every Session still joins its Workspace after its first turn (ADR 0010)
  and is titled and disposed as before.
- Conversation state lives only in plugin records; the temporary Session log is discarded
  with its Session. Retrying a reply is safe because replies are idempotent by
  `outboxId` hash.
- A message whose turn completed without a reply is no longer retried automatically; it is
  recorded as `dead` with the reason for an operator to inspect.
