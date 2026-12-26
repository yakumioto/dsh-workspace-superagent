# ADR 0028 — One-off tasks started from an IM conversation

Date: 2026-12-26 · Status: accepted

See ADR 0016 on the temporary Session lifecycle and ADR 0023 on the IM
conversation Session.

## Context

An IM conversation Session has the complete tool set but is held to the
"questions + create an Issue" role by `prompts.im`. Issue tools only operate
on this workspace's repository, and `superagent_push` / `superagent_create_pr`
/ `superagent_report` require the calling Session to own an active Run. An IM
user therefore cannot ask for a one-off job that is not a bug or feature of
this project — for example removing a stale note from a plugin-market entry
in another repository and opening a PR. That is neither a code change in this
workspace nor a legitimate Issue here.

## Decision

A one-off task is a durable Task record plus a temporary Run with purpose
`task`, started by the IM conversation Session with
`superagent_start_task(repository, instruction)` and cancelled with
`superagent_cancel_task`. A task is not bound to a platform Ticket: its
synthetic ticket id is `task:<runId>`, like a release Run's.

The **target repository must be one of the enabled workspaces configured by
the operator**; the plugin resolves it from the configuration table, so an
unconfigured repository is refused by code, not by prompt text. The task target must
be a different workspace than the conversation's own (a change to this project
is an Issue, not a task). The IM prompt lists the other configured repositories
that tasks may target. The workspace list is the authorization boundary and
the place credentials come from; a repository outside it needs the operator to
add a workspace first. The originating message was already authorized by that
workspace's IM grant; the operator's decision to have another workspace
configured is what makes its repositories and credentials reachable by tasks
from other conversations, so there is no second per-workspace grant check.

Each task Run works in the target workspace's own worktree on a fresh branch
`task/<8 hex>`, using the target workspace's preset, model, proxy, timeout and
full tool set. One task runs per target workspace at a time. The task Session
is a separate temporary Session, not the originating conversation Session, so
it does not reuse or pollute the conversation binding.

A task PR is recorded with `source.kind = 'task'`; it is not an internal
development PR of the target workspace, so it triggers no release, base sync,
conflict repair, review, review trigger or VERSION check. Its worktree is
reclaimed after the PR is merged or closed, or after the retention window when
there is no PR.

When the task Run ends (success, failure, cancellation or interruption), the
plugin delivers a structured task-result message as an **internal inbound
message** back to the originating IM conversation (`synthetic: true`), as a
new message of that conversation's long-lived Session. That Session then
writes the user-facing reply with `superagent_reply`; the plugin never replies
to the user directly, so the user gets one answer in the conversation's own
voice and the conversation history records what happened. The result message
is idempotent per task id. A task interrupted by a planned plugin stop resumes
once as a new Run on the same branch at the next start; a crash-interrupted
task is not retried and its outcome is reported to the conversation on
startup.

## Consequences

- Starting a task is a tool call made by the IM Session, not a slash command:
  the Session judges what belongs to this project's codebase and what is a
  one-off task. The enforced gate is the configured-workspace target list, not
  the judgement.
- A task may change a repository the operator has configured, so the operator
  controls the reachable set by the workspace list and its credentials. There
  is no per-task approval; the task is a normal authorized IM user's request.
- Only one task per target workspace at a time keeps the execution entry
  bounded without a new concurrency setting; the existing `maxConcurrency`
  also applies.
