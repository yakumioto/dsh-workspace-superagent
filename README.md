# dsh-workspace-superagent

Per-workspace resident development assistant for DeepSeek Harness (DSH 0.3.0-rc.1).
One DSH Workspace is one Git project. An IM bot talks to that workspace's resident
**Main Session**; Git Issue events that meet the admission policy trigger a fresh
**Worker Session** per Run, which works in a plugin-managed worktree and opens a pull
request. A human always performs the merge.

Stage 1: **single platform end-to-end** —
DingTalk Stream bot → Main Session creates issue → admission → Run → Worker opens
GitHub PR → review triggers a new Worker on the same branch → human merge.

Stage 2: **independent review and anomalies** —
external PR read-only review (detached tree, read-only sandbox, no shell/write tools,
trusted base-branch AGENTS.md), PR provenance strictly from the CallIntent ledger
(receipt-lost merge), event dedupe/stale-version filtering, per-Ticket and per-branch
locks with a queued concurrency limit, pending-event merge into one next Run, crash
recovery (interrupted + side-effect reconciliation + inbound replay), failure limit
and waiting-without-retries, and safe worktree reclamation (never `--force`).
Stage 3 (this repo's current state): **three Git platforms** — the same core flow on
GitHub (`gh`), GitLab (REST v4) and Gitea (REST v1), each with its own signed/token webhook
route (`/superagent/github`, `/superagent/gitlab`, `/superagent/gitea`) and event normalizer.
Verified on a real local Gitea 1.22.6 and a real local GitLab CE 17.10.0 (real REST and
Issue/MR/Note webhooks), plus an in-process GitLab REST v4 stub for offline regression;
GitHub as in stages 1/2. Limits (no Gitea CI-status webhook; no event polling; no CI query
on the ForgePort) are recorded in `docs/research/stage3-git-platforms.md`.

See `docs/design/workspace-superagent-design.md` for the full design,
`docs/adr/0002-stage2-review-and-recovery.md` and `docs/adr/0003-three-git-platforms.md`
for the stage decisions and `docs/research/stage0-host-experiments.md` for the host
experiments it rests on.

## Install (local bundle)

The source lives here and is installed as a local bundle through the DSH plugin manager
(do not edit the profile by hand):

```
plugin_manager install_bundle({ target: "/home/mioto/workspace/me/dsh-workspace-superagent" })
```

`package.json` declares `dsh.bundle.patch = ./cordis.patch.yml`, which inserts one Host row
`workspace-superagent` with an empty `config.workspaces`. Configure workspaces in the
profile's `cordis.patch.yml` (or on the row) as shown below.

## Configuration

```yaml
- id: workspace-superagent
  config:
    readinessPollMs: 60000                   # poll internal PRs for mergeability/CI
    webhookPath: /superagent/github
    giteaWebhookPath: /superagent/gitea
    gitlabWebhookPath: /superagent/gitlab
    workspaces:
      - workspacePath: /path/to/project        # existing directory, registered as a DSH Workspace
        forge: github                          # github (default) | gitlab | gitea
        host: github.com                       # required for gitlab/gitea (e.g. git.example.com)
        apiUrl: https://git.example/api/v4     # optional; defaults to https://<host>/api/v4 or /api/v1
        repository: owner/name                 # repository path (GitLab: namespace/project)
        tokenRef: GIT_TOKEN                    # gitlab/gitea API token credential ref (github uses gh login)
        webhookSecretRef: MY_GH_WEBHOOK_SECRET # credential ref (dsh credentials) or env var name
        webhookSigningTokenRef: WH_SECRET      # optional GitLab signing token (whsec_...)
        triggerLabels: []                      # empty = an opened Issue starts a Run
        allowedIdentities: []                  # empty = any actor
        maxConcurrency: 2
        retryLimit: 3
        agentPreset: standard
        baseBranch: main
        worktreeDir: .worktrees
        workerTimeoutMs: 1800000               # default 30 min
        reviewExternalPr: true                 # read-only review of external PRs
        reclaimWorktrees: true                 # reclaim delivered, clean worktrees
        model: { provider: ..., model: ... }   # optional Worker/Main model override
        bot:
          botId: my-dingtalk-bot
          platform: dingtalk
          clientIdRef: DINGTALK_CLIENT_ID      # credential ref or env var
          clientSecretRef: DINGTALK_CLIENT_SECRET
          allowedUsers: [user-id]
          enabled: true
```

Secrets are resolved through `ctx.credentials` (falling back to environment variables), never
stored in tickets, logs or model context.

## What it does

- **IM inbound (DingTalk Stream)**: each enabled bot connects with `dingtalk-stream`, ACKs the
  Stream frame synchronously with its `headers.messageId`, dedupes by that key durably, checks
  `allowedUsers`/`allowedGroups`, and delivers the message to the workspace Main Session.
- **Main Session**: answers questions, searches/reads issues, creates issues
  (`superagent_create_issue`, idempotent by title) and replies (`superagent_reply`). Tools
  `write/edit/apply_patch/bash/subagent/...` are removed with `tools.restrict`.
- **Git webhooks** (`POST /superagent/github|gitea|gitlab`, each verified with its platform's
  signature/token): issues, comments, pull requests / merge requests, reviews, review comments
  and failed checks / pipelines are normalized and stored once per delivery id. Tickets update immediately; Runs only start when admission passes.
- **Admission** (pure rules in `lib/core/ticket-logic.js`): trigger labels (empty = no gate, so
  an opened Issue starts a Run), allowed identities, ticket state/lock, branch lock, workspace
  concurrency and retry limit.
- **Processed marker**: an Issue whose linked PR passes CI and has no merge conflict is marked
  `processed` — comment on the Issue, label `已处理`, and a reply to the IM conversation that
  created the Issue (IM-created only; a developer-created Issue just gets comment + label). The
  Issue is never closed by the plugin: the PR body carries `Closes #<n>`, so the platform closes
  it when a human merges. Readiness is checked on PR webhooks and by a poll (`readinessPollMs`).
- **Run / Worker**: every Run creates a brand-new Session through `ctx.agents.create` (the
  plugin holds the `AgentHandle` to `dispose()` it), moves it into `.worktrees/<slug>` with
  `workingDirectory.set`, sends the event/ticket/history prompt, and records `turn/end` +
  `superagent_report` as the result. No report → `unverified`.
- **Plugin tools for Workers**: `superagent_push` (push the Run branch), `superagent_create_pr`
  (writes a CallIntent ledger entry first; the PR ticket's `source.kind = 'run'` comes from
  that record), `superagent_comment` (echo-suppressed comment), `superagent_report`.
  Worker `bash` is denied `git push/merge/rebase` and `gh pr create`; `approval` policy is `never`
  and `ask_user_question` is removed.
- **External PR review**: an external PR ticket is reviewed read-only — detached tree pinned to
  the reviewed commit, `read-only` permission preset, shell/write/subagent/plugin write tools
  removed, and every `agent-instructions` message replaced with the base branch's AGENTS.md.
  Its events never grant write access; `superagent_comment` is the only external action.
- **Human merge**: merge/close webhooks update the PR ticket (`closed`/`merged`); a delivered,
  clean worktree with no live Session is reclaimed with `git worktree remove` (never `--force`);
  unmerged close, failed runs, dirty trees and missing directories keep the scene.
- **Recovery**: on start, a Run left `running` becomes `interrupted` (ticket `needs_human`) after
  unconfirmed PR/comment intents are reconciled against the platform; pending inbound IM
  messages are re-delivered; queued Runs resume.

## Layout

```
lib/index.js          plugin entry (apply/inject/Config), webhook route, guards, surface
lib/config.js         Config schema
lib/store/            storage domain (zod) + repo access
lib/im/               IM contract + DingTalk Stream adapter
lib/forge/            GitHub/Gitea/GitLab ForgePorts + webhook verification/normalization
lib/core/             service, router/admission, runner, worktrees, session host, prompts,
                      provenance (CallIntent matching), review-guard (read-only stance)
lib/tools/            plugin tool registration + pre-execute guards
test/                 unit tests (node --test)
experiments/stage1/   stage-1 isolated-DSH_HOME harness + fake gh
experiments/stage2/   stage-2 harness: external review, anomalies, crash recovery (README.md)
experiments/stage3/   stage-3 harness: real local Gitea e2e, real local GitLab CE e2e, GitLab stub
```

## Test

```bash
npm test
```

Unit tests cover GitHub event normalization, admission rules and ticket state, the DingTalk
adapter contract (ACK-first, frame messageId dedupe), guards, prompt assembly and the router.
The stage-1 integration harness is described in `experiments/stage1/README.md`.

## Known limitations (stage 1)

- Gitea 1.22 has no CI-status webhook: failed CI on Gitea does not trigger a repair Run; its
  combined commit status is read on the readiness poll.
- Readiness needs a review approval where a project requires one; the plugin only checks CI and
  merge conflicts.
- GitLab core flow is verified on a real local GitLab CE 17.10.0; a stub harness remains for offline regression.
- Comment-result reconciliation after a crash is conservative: an unconfirmed comment stays
  `unknown` (never posted twice) rather than being searched for on the platform.
- Real GitHub API and real DingTalk gateway are not exercised by the integration harness
  (fake `gh`, injected IM; the gateway was verified in stage 0).

## Configuration page

The bundle also ships a browser half (`client.js`, declared as `dsh.client`). It
registers the same **Workspace SuperAgent** page in three places, all under the
id `workspace-superagent`:

- as a global main panel with a sidebar entry (`main` key + `sidebar.panellist`
  row, order 15) — the page then shows a tab bar, **Overview** (service status,
  bound workspaces, IM bots) and **Configuration** (webhook paths and workspace
  form); selecting the sidebar row opens it without binding a Session;
- as a Settings section (`settings.section`, order 30, with a navigation icon),
  showing status and configuration together without tabs;
- on the bundle's page in Plugins, which reuses the Settings section entry.

The page:

- reads the effective config and the registered workspaces through the
  authenticated Connection RPC channel `/workspace-superagent-admin`;
- shows service status (bindings, active and queued runs) and whether each
  credential reference resolves (never the secret value);
- edits webhook paths and workspace rows (forge, repository, token/webhook
  references, trigger labels, concurrency, agent preset, model override, IM
  bot binding) as one complete draft and saves it through the Host's
  `configEditor.edit`, which validates the Config schema, writes the profile
  patch and restarts the plugin;
- picks the model override from the DSH model catalog
  (`ctx.remote.models.catalog()`, the same catalog as DSH's own model
  selector): one dropdown grouped by provider, an empty "follow the host
  default" choice that removes the `model` key, and a reasoning-effort dropdown
  when the chosen model offers efforts (choosing "default" clears
  `reasoningEffort` to the model's default). A saved provider/model that is no
  longer in the catalog stays selected and is kept on save, with a warning;
  when the catalog, or one provider's part of it, cannot be read the page says
  so and keeps the saved value;
- guards saves with a revision hash and surfaces schema/conflict errors.

Removing a workspace row (or turning a bot off) disables that durable binding
and bot at the next start, so its webhook events and IM messages stop; the
ticket and run history stays. A field the page does not show (`ghCommand`)
keeps the value the raw row carried.

Saving a config restarts the plugin (the Config has no volatile fields); runs in
progress go through the normal recovery path. The RPC channel requires an
authenticated owner Peer — the existing anonymous webhook routes are unchanged.
