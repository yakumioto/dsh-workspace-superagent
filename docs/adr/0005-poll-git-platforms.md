# ADR 0005 — Stage 4: poll Git platforms instead of receiving webhooks

Date: 2026-12-19 · Status: accepted · Stage: 4 (outbound-only Git event intake)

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
   becomes `*_reopened`.
4. **Stable ids, durable state.** Every event's `providerEventId` is derived from platform ids
   and versions (`poll:<forge>:<type>:<number>:<kind>:<version>`, or comment/review/check ids),
   so re-scanning the overlap window only produces router duplicates. Cursors and snapshots
   live in the storage domain (`pollState`, `pollSnapshots`). A failed poll keeps the cursor,
   records `lastError`, and backs off 2× per failure up to 15 minutes.
5. **Platform fetch shapes** (`lib/forge/{github,gitlab,gitea}.js`):
   - GitHub: `GET /repos/{o}/{r}/issues?state=all&since=…` (PRs flagged by `pull_request`, then
     `/pulls/{n}` for head/merge facts), `/issues/comments?since=…`, `/pulls/comments?since=…`,
     `/pulls/{n}/reviews` and `/commits/{sha}/check-runs` + `/commits/{sha}/status` for tracked
     internal PRs. Uses the existing `gh` login; check runs are not available to fine-grained
     PATs.
   - GitLab: `/projects/{id}/issues|merge_requests?updated_after=…`, per-object notes (no
     project-wide notes list), `/merge_requests/{iid}/approvals` and
     `/pipelines?sha=…&updated_after=…` for tracked PRs. `updated_after` is inclusive, hence
     the overlap window. Token needs `api` (writes) / `read_api` (reads).
   - Gitea: `/repos/{o}/{r}/issues?since=…` (PRs included, detail from `/pulls/{n}`),
     `/issues/comments?since=…`, `/pulls/{n}/reviews`, `/commits/{sha}/statuses`. Token needs
     `read:issue` + `read:repository` plus write scopes.
6. **Gitea CI is no longer a gap.** Because CI is read through the API on every poll, a failed
   Gitea CI now produces `pr_check_failed` and can trigger a repair Run.

## Consequences

- The DSH web service exposes no anonymous Git routes; the only network dependency is the
  outbound API access the plugin already needed for issues, PRs and comments.
- Events arrive up to one poll interval late (plus platform API latency); readiness polling
  (`readinessPollMs`) still runs on the same cadence as before.
- Rate-limit budget: GitHub authenticated 5,000 req/h (304s are free), GitLab.com 2,000
  req/min, self-managed GitLab and Gitea unbounded by default. Reviews/checks are only fetched
  for tracked internal PRs, so the per-poll cost grows with open tracked PRs, not repository
  history.
- Known limits: GitLab has no project-wide comment feed (comments on untracked Issues are only
  noticed when the Issue itself changes); GitHub `sort=updated` paging can drift (tolerated by
  the overlap window + stable ids); Notifications APIs are not used because none of the three
  platforms delivers unsubscribed activity. Details: `docs/research/polling-git-platforms.md`.
