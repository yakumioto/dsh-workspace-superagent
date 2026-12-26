# ADR 0028 — One-off tasks started from an IM conversation

Date: 2026-12-26 · Status: accepted

Amended: 2026-12-26 (issue #164 — a task is no longer limited by project or
git repository; it runs in the conversation's own workspace, and the
configured-workspace target list is no longer an authorization boundary).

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
`superagent_start_task(instruction, repository?)` and cancelled with
`superagent_cancel_task`. A task is not bound to a platform Ticket: its
synthetic ticket id is `task:<runId>`, like a release Run's.

A task is **not limited by project or git repository**. The only placement
rule is that its Session is created in the **workspace of the conversation
that started it** (`workspaceId = record.workspaceId`, cwd in that workspace's
task worktree), using that workspace's preset, model, proxy, timeout and full
tool set. `repository` is an optional hint from the instruction, recorded on
the Task for the Run title, the prompt and the result report; the plugin
neither validates it against the configured workspaces nor rejects the
conversation's own repository. The task may work on any repository (including
one that is not a configured workspace), on this workspace's project, or on
no repository at all (lookup, operations); the worker makes its own checkout
of another repository outside this workspace's checkout (for example
`git clone` into a temporary directory, keeping the task worktree clean) and
opens a PR there with git/gh, because `superagent_push` /
`superagent_create_pr` only operate on this workspace's Run branch. The
plugin never modifies the user's checkout, and a dirty task worktree is never
force-reclaimed (the prompt tells the worker to keep it clean).

Why this is not a new authorization hole: the originating message was already
authorized by that workspace's IM grant, and the task runs with the same
reach as the workspace's own Worker — full tool set, shell, git and `gh`. The
authorization boundary is therefore "an authorized IM user may run a one-off
task in this workspace", not a list of repositories. There is no second
per-workspace grant check and no configured-workspace target list.

Each task Run works in the originating workspace's own worktree on a fresh
branch `task/<8 hex>`. One task runs per originating workspace at a time. The
task Session is a separate temporary Session, not the originating
conversation Session, so it does not reuse or pollute the conversation
binding.

A task PR is recorded with `source.kind = 'task'`; it is not an internal
development PR of that workspace, so it triggers no release, base sync,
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
  the Session judges what is a one-off task from the instruction. The enforced
  rule is only where the Session runs (the originating workspace), not which
  repository it may touch.
- A task has the same reach as this workspace's own Worker: it may change any
  repository the credentials on the host allow, exactly as a Worker could. The
  authorization boundary is the workspace's IM grant, not a repository list;
  there is no per-task approval. The IM Session still directs work that is a
  bug or feature of this workspace project to an Issue by default, but that
  is prompt convention, not a tool restriction.
- Only one task per originating workspace at a time keeps the execution entry
  bounded without a new concurrency setting; the existing `maxConcurrency`
  also applies.
- A task that targets another repository must clone or locate it itself
  outside this workspace's checkout; the plugin provides no clone location
  or credentials beyond what the host's git/gh already has.
