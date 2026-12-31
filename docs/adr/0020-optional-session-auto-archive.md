# ADR 0020 — Optional hourly archive of idle plugin Sessions

Date: 2026-12-23 · Status: accepted · Stage: session retention (issue #104)

Amends: ADR 0014 (its "no automatic archive or cleanup" consequence is replaced by the
opt-in archive below; the temporary Session lifecycle itself is unchanged)
Superseded in part by ADR 0023: IM conversation Sessions bound in `im_conversations` are
protected from auto-archive while they remain bound.
Amended in part by ADR 0039: `autoArchiveSessions` is a volatile field, so toggling it on the
configuration page starts or stops the archive timer without reloading the plugin.
Amended in part by ADR 0043: the field is no longer volatile (nothing is), and toggling it still
starts or stops the archive timer in place — now because the plugin applies every save itself.

## Context

Every plugin Session (IM Q&A, issue, merge, review, release) is disposable: after its
turn the plugin disposes the Agent but keeps the Session log, messages and Workspace
membership. Nothing in the plugin archived those Sessions; the Sessions an operator
saw leaving the active list were disposed (ADR 0014), not archived. Over time the
Workspace list accumulates old plugin Sessions, and an operator asked for an optional
way to archive the stale ones automatically without touching the temporary Session
lifecycle or human-created Sessions.

## Decision

1. **The switch is opt-in and off by default.** `autoArchiveSessions` (boolean,
   default `false`) is configured on the configuration page as a checkbox and saved
   through the normal configuration path. While off, no archive timer is registered
   and no archive call is made; a manual check archives nothing.
2. **Every plugin Session is recorded in the durable `managed_sessions` table** when
   it starts, whatever the switch says, so enabling the option later also covers
   Sessions created before it was enabled. The table is the scope boundary: human
   GUI Sessions are never in it and are never auto-archived.
3. **An enabled plugin checks once an hour and archives Sessions idle for more than
   24 hours.** The timer starts and stops with the plugin and is `unref()`ed; a restart
   does not catch up, the next tick applies naturally. The age comes from the host's
   Session record first (`sessionQuery.readSession` header `createdAt` and event
   `time`, or a live Session's header `createdAt`), falling back to the plugin's own
   creation/turn-end/disposal times. A Session is archived only when the age is
   strictly greater than 24 hours.
4. **Archiving uses the host's `workspaceRegistry.archiveSession`** (without
   `stopActivity`): it adds the Session to the host archive set and never deletes the
   log, messages or Workspace membership. Running Sessions are skipped; host activity
   the plugin cannot see is still refused by the host (`WorkspaceActiveSessionError`)
   and skipped for that tick. A Session the host no longer knows is dropped from the
   ledger. An archived Session can be unarchived manually; the plugin records its own
   archive action and does not archive a Session the user unarchived again.
5. **Answering never archives.** The IM Q&A Session is only disposed after its turn,
   as in ADR 0014; it stays unarchived and in the Workspace list. An IM conversation
   Session that is still bound in `im_conversations` is skipped by the archive (ADR
   0023); a replaced or reset one is archived normally when idle.

## Consequences

- With the default configuration nothing changes for existing installations.
- The `managed_sessions` ledger is the only new durable state; it grows by one small
  record per plugin Session and drops records whose Session no longer exists.
- If the host exposes no Session timestamps, the plugin's own recorded activity is the
  fallback; both sources only ever make the decision use the latest observed activity.
