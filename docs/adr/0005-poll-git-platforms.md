# ADR 0005 — Stage 4: poll Git platforms instead of receiving webhooks

Date: 2026-12-19 · Status: accepted · Stage: 4 (outbound-only Git event intake)
Amended: 2026-12-24 (issue #123 — terminal Issues/PRs are no longer tracked or queried; workspaces poll in parallel with one in-flight poll per workspace)
Amended: 2026-12-25 (issue #144 — a plugin-created Issue opens even when the first baseline is later than its creation)
Amended in part by ADR 0043: the poll cursor and snapshots named below live in the plugin's own
SQLite record store rather than a Host storage domain; the tables and their keys are unchanged.

## Context

Stage 1–3 let each Git platform deliver events to the plugin over an inbound HTTP route
(`/superagent/github|gitea|gitlab`) verified with a shared webhook secret. That makes the DSH
web service an internet-facing endpoint and asks the operator to create and rotate a second
secret per platform. The agent's role is the opposite direction: the plugin already holds
`gh` / API tokens to read and write the repository, so it should discover changes by asking
the platform, not wait to be called.

## Decision

1. **No inbound route.** `lib/index.js` no longer injects `webServer`, registers no webhook
   route, and resolves no webhook secret. `webhookPath`, `giteaWebhookPath`,
   `gitlabWebhookPath`, `webhookSecretRef` and `webhookSigningTokenRef` are removed from the
   Config schema, the admin page and the workspace row. Existing profile rows carrying those
   fields are tolerated (the schema ignores unknown keys) and the fields are dropped on the
   next save.
2. **The plugin polls.** `lib/core/poller.js` runs every `pollIntervalMs` (default 60 s, 0
   disables) per enabled workspace. It asks the ForgePort for changes since the durable cursor
   minus a 120 s overlap window, then `lib/forge/poll-events.js` diffs each Issue/PR against
   the stored snapshot and synthesizes the same normalized event kinds the webhook normalizers
   produced (opened / labeled / unlabeled / edited / closed / reopened, PR synchronized /
   merged / closed, comments, review comments, reviews, checks).
3. **Baseline, not backfill.** The first successful poll records every currently open Issue/PR
   as a snapshot and sets the cursor to that moment; nothing is replayed. An object created
   after the baseline becomes `*_opened`; a snapshot whose state flips from closed to open
   becomes `*_reopened`. An open Issue this workspace created with
   `superagent_create_issue` (a confirmed CallIntent) is not history: even when its
   `createdAt` is before the baseline (or an earlier baseline stored its snapshot without a
   Ticket), the next poll emits its `issue_opened` once and admission decides whether it
   starts a Run. The poller only passes self-created Issues that still have no Ticket, so the
   event never repeats after the Ticket exists; the stable event id also dedupes a re-read.
4. **Stable ids, durable state.** Every event's `providerEventId` is derived from platform ids
   and versions (`poll:<forge>:<type>:<number>:<kind>:<version>`, or comment/review/check ids),
   so re-scanning the overlap window only produces router duplicates. Cursors and snapshots
   live in the storage domain (`pollState`, `pollSnapshots`). A failed poll keeps the cursor,
   records `lastError`, and backs off 2× per failure up to 15 minutes.
5. **Platform fetch shapes** (`lib/forge/{github,gitlab,gitea}.js`):
   - GitHub: `GET /repos/{o}/{r}/issues?state=all&since=…` (PRs flagged by `pull_request`, then
     `/pulls/{n}` for head/merge facts), `/issues/comments?since=…`, `/pulls/comments?since=…`,
     `/pulls/{n}/reviews` and `/commits/{sha}/check-runs` + `/commits/{sha}/status` for tracked,
     non-terminal internal PRs (see §7). Uses the existing `gh` login; check runs are not available to fine-grained
     PATs.
   - GitLab: `/projects/{id}/issues|merge_requests?updated_after=…`, per-object notes (no
     project-wide notes list), `/merge_requests/{iid}/approvals` and
     `/pipelines?sha=…&updated_after=…` for tracked, non-terminal PRs (see §7). `updated_after` is inclusive, hence
     the overlap window. Token needs `api` (writes) / `read_api` (reads).
   - Gitea: `/repos/{o}/{r}/issues?since=…` (PRs included, detail from `/pulls/{n}`),
     `/issues/comments?since=…`, `/pulls/{n}/reviews`, `/commits/{sha}/statuses` for tracked,
     non-terminal PRs (see §7). Token needs
     `read:issue` + `read:repository` plus write scopes.
6. **Gitea CI is no longer a gap.** Because CI is read through the API on every poll, a failed
   Gitea CI now produces `pr_check_failed` and can trigger a repair Run.
7. **Terminal objects are not queried again.** `trackedFor()` only passes non-terminal
   objects to the ForgePort: a closed Issue (`state === 'closed'` or `externalState === 'closed'`)
   and a merged/closed PR (`externalState` `merged` / `closed`, or `state === 'closed'`) are
   dropped from `tracked.objects` and `tracked.prs`. A `processed` Issue is still open and stays
   tracked. A reopened object reappears through the platform's updated-since list and is tracked
   again, so `*_reopened` still fires. Each ForgePort's `pollChanges()` also skips the
   per-PR reviews/approvals/checks/statuses for a terminal PR; late review/check/comment events
   on a terminal PR could not reopen it under the existing terminal semantics.
8. **Workspaces poll in parallel, one poll per workspace.** `poll()` starts one in-flight poll
   per enabled workspace and does not serialize across workspaces: a slow or failing workspace
   cannot delay the others, and each workspace keeps its own `running` guard, cursor,
   `failures` and `skipUntil` backoff. A timer tick that arrives while a workspace's previous
   poll is still in flight skips that workspace only. The store writes (events, snapshots,
   `poll_state`) are keyed per workspace, so parallel polls cannot cross-contaminate.

## Consequences

- The DSH web service exposes no anonymous Git routes; the only network dependency is the
  outbound API access the plugin already needed for issues, PRs and comments.
- Events arrive up to one poll interval late (plus platform API latency); readiness polling
  (`readinessPollMs`) still runs on the same cadence as before.
- Rate-limit budget: GitHub authenticated 5,000 req/h (304s are free), GitLab.com 2,000
  req/min, self-managed GitLab and Gitea unbounded by default. Reviews/checks are only fetched
  for tracked, non-terminal internal PRs, so the per-poll cost grows with open tracked PRs,
  not repository history.
- Detection latency stays at the `pollIntervalMs` order even when a workspace has a long
  history of merged/closed PRs: those PRs no longer cost per-poll API calls, and a slow
  workspace no longer blocks the poll round of the others.
- Known limits: GitLab has no project-wide comment feed (comments on untracked Issues are only
  noticed when the Issue itself changes); GitHub `sort=updated` paging can drift (tolerated by
  the overlap window + stable ids); Notifications APIs are not used because none of the three
  platforms delivers unsubscribed activity. Details: `docs/research/polling-git-platforms.md`.
