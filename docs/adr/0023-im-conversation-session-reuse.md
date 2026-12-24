# ADR 0023 — One long-lived Session per IM conversation

Date: 2026-12-24 · Status: accepted · Stage: IM conversation reuse (issue #122)

Amends ADR 0014 (per-message temporary Session and plugin-recorded history), ADR 0016
(IM trigger per message), ADR 0020 (archive protection) and ADR 0022 (IM conversations
keep a separate Session, now one per conversation).

## Context

Every authorized IM message started a fresh temporary Session and was disposed after
its turn. Continuity came from a plugin-recorded "Recent conversation" block: the last
20 inbound messages (about 4000 characters) with their sent replies and created Issues,
injected into the prompt. That block was a lossy copy of the conversation: tool calls,
reading results and clarifications were lost, and the per-message Session titles
(`问答 · <message summary> · <short hash>`) spread a single conversation across many
Workspace Sessions.

Development Runs already resume a persisted Session (`ctx.agents.resume`,
`launcher.start({ resume })`), and the shared lifecycle already supports resume, title,
setup and beforeDispose. IM conversations can use the same mechanism.

## Decision

1. **One IM conversation owns one Session.** The conversation identity is the existing
   queue key `workspaceId|platform|botId|conversationType|conversationId`; different
   users' direct messages and different groups stay isolated. The binding is persisted
   in the `im_conversations` table (`sessionId`, current `title`, timestamps) so a
   plugin restart resumes the same Session. No Session type, role or new config is
   introduced; the IM prompt key and the shared lifecycle are unchanged.
2. **Each message resumes, delivers only that message and disposes the Agent.** A bound
   Session that is missing, archived or cannot be resumed is replaced by a new Session
   and the binding is updated; a Session still live (owned by this or another process)
   is never replaced — the message stays pending for a later retry without consuming an
   attempt. A live Agent the host keeps idle (DSH keeps a Session opened in the GUI
   live) is not a second owner: the plugin delivers the turn into it and leaves it with
   the host, which keeps it (the plugin never disposes a borrowed Agent). After the
   turn its own Agent is disposed and the Session log stays as the conversation
   history.
3. **The plugin history block is deleted.** `HISTORY_MESSAGES`, `HISTORY_MAX_CHARS`,
   `conversationHistory`, `formatConversationHistory` and the `history` parameter of
   `buildImPrompt` are removed. History, context recovery and compaction belong to the
   native DSH Session. The inbound, outbox and call records stay for their own purposes
   (tracking, retries, idempotency).
4. **The title follows the latest topic.** Format `问答 · <latest topic>` with the
   existing 80-byte truncation, no project name and no short hash. A message that only
   acknowledges or continues ("继续", "好的", "就这样做") keeps the current title. The
   same Session is retitled in place; a human rename is never overwritten. No extra LLM
   request is made for titles.
5. **`/new` starts a fresh conversation.** An exact `/new` message drops the binding
   and replies; the next message creates a new Session. The reset itself creates no
   Session and does not inherit the old context.
6. **Auto-archive skips bound IM conversation Sessions.** While a conversation binding
   points at a Session, the hourly archive never archives it. After `/new` or a
   replacement the old Session is no longer protected and is archived normally when
   idle.
7. **Every message still syncs the base branch.** The base snapshot is held per
   inbound message (not per Session), released when that turn's Agent is disposed, so
   snapshots are reclaimed even though the Session persists. Only the current message,
   sender and conversation, `inboundKey`, the latest snapshot info and the behavior
   constraints are delivered each turn.

## Consequences

- Continuity covers the full Session history (answers, tool results, clarifications),
  not only the last 20 plugin-recorded messages; prompts no longer repeat history.
- The Workspace Session list has one entry per conversation instead of one per message.
- Degraded Session (archived/deleted) is rebuilt automatically, so a replaced
  conversation loses its earlier context; the binding makes the replacement visible.
- Queueing, deduplication, retries, timeouts, orphan recovery and idempotent replies
  keep their existing meaning. A retried message resumes the same Session, so the failed
  attempt's user message stays in its history; `superagent_reply` (idempotent per
  `inboundKey`) and Issue creation (idempotent by title) still prevent duplicate
  external effects, and a reply must reference the current message's ref.
