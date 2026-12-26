# DSH Workspace SuperAgent user guide

[Back to the overview](../README.en.md) · [简体中文](guide.md)

[Install](#install) · [Configuration](#configuration) · [Features](#features) · [Known limitations](#known-limitations) · [Contributing](#contributing)

Binds DSH workspaces to Git repositories and IM bots; turns messages into Issues, Runs, and pull requests for human review.

A development assistant per DSH Workspace for DeepSeek Harness (DSH), with the host range `>=0.3.0-rc.1 <0.5.0-0` declared in `engines.dsh` (the current development and runtime host is 0.4.0-alpha.1). One DSH Workspace is one Git project: each IM conversation (workspace × bot × conversation) reuses one long-lived Session, resumed per message and disposing only the Agent after its turn; Git Issue events that meet the admission policy start work in a plugin-managed worktree. Follow-up Runs on an open internal pull request resume its development Session. The plugin keeps one Session concept only: all plugin-created temporary Sessions share one create/deliver/wait/dispose path, and what started a Session (an IM message, an Issue/PR event, a review) only selects what this Session does (its prompt and whether it is bound to a Run), not a Session type. A human always performs the merge.

Core flow and capabilities:

- **End-to-end main flow** — DingTalk Stream bot → an IM-triggered temporary Session creates an Issue → admission → Run → Worker opens a GitHub PR → review events start another Run in the development Session → human merge.
- **Independent review and anomalies** — external PR review on a detached tree, PR provenance strictly from the CallIntent ledger (receipt-lost merge), event dedupe/stale-version filtering, per-Ticket and per-branch locks with a queued concurrency limit, pending-event merge into one next Run, crash recovery (interrupted + side-effect reconciliation + inbound replay), failure limit and waiting-without-retries, and safe worktree reclamation (never `--force`).
- **Three Git platforms** — the same core flow on GitHub (`gh`), GitLab (REST v4) and Gitea (REST v1), each with its own ForgePort.
- **Outbound polling only** — the plugin polls each platform's API (`lib/core/poller.js`, `lib/forge/poll-events.js`); there is no inbound webhook route and no webhook secret.

See [docs/design/workspace-superagent-design.md](design/workspace-superagent-design.md) for the full design, [docs/adr/0002-stage2-review-and-recovery.md](adr/0002-stage2-review-and-recovery.md) and [docs/adr/0003-three-git-platforms.md](adr/0003-three-git-platforms.md) for the stage decisions, and [docs/research/stage0-host-experiments.md](research/stage0-host-experiments.md) for the host experiments it rests on. Per-platform endpoints, limits and rationale are in [docs/research/polling-git-platforms.md](research/polling-git-platforms.md) and [docs/adr/0005-poll-git-platforms.md](adr/0005-poll-git-platforms.md).

## Install

The plugin is published to npm under the package name `@yakumioto/dsh-workspace-superagent`; its version matches the repository's top-level `VERSION` file (and the corresponding `vX.Y.Z` tag and GitHub Release). Install it into a DSH profile with the DSH CLI:

```
dsh plugin --profile web add @yakumioto/dsh-workspace-superagent
```

Or through the DSH plugin manager (do not edit the profile by hand):

```
plugin_manager install_bundle({ target: "@yakumioto/dsh-workspace-superagent" })
```

The profile records the bundle under its package name `@yakumioto/dsh-workspace-superagent` as an npm dependency; the DSH plugin page and market show updates as semantic versions (for example `0.10.0 → 0.11.0`).

`engines.dsh` in `package.json` declares the supported DSH host range as `>=0.3.0-rc.1 <0.5.0-0`; hosts before 0.3.0 are no longer supported, because the client page uses the DSH client UI primitives (shipped as a client module only from 0.2.3-alpha.3; see ADR 0027). When installing and loading the plugin, DSH checks that range with prerelease-aware semantic-version comparison and refuses to load on an unsupported host. When `engines.dsh` is declared, DSH considers it alone for compatibility and ignores `@deepseek-ai/dsh-*` entries in `peerDependencies`; the `@deepseek-ai/schemastery` peer declaration is unaffected.

You can also install from the GitHub source (always the latest default-branch commit; the version matches `VERSION`, but the update list shows a commit hash instead of a version):

```
dsh plugin --profile web add github:yakumioto/dsh-workspace-superagent
```

Or `plugin_manager install_bundle({ target: "github:yakumioto/dsh-workspace-superagent" })`. The profile records the bundle under its package name `@yakumioto/dsh-workspace-superagent` with a floating `github:` dependency; that install supports the plugin's built-in update described under Update.

For local development, install the checkout instead:

```
plugin_manager install_bundle({ target: "/path/to/dsh-workspace-superagent" })
```

`package.json` declares `dsh.bundle.patch = ./cordis.patch.yml`, which inserts one Host row `workspace-superagent` with an empty `config.workspaces`. Configure workspaces in the profile's `cordis.patch.yml` (or on that Host row) as shown below.

### Update

Installing the plugin again is not an update: with the plugin already installed, DSH refuses the same spec as `already-installed`. Update with one of:

- **DSH plugin manager:** an npm install can use the plugin page's update action directly (registry packages); alternatively `remove_bundle` the package `@yakumioto/dsh-workspace-superagent`, then `install_bundle` the same spec again.
- **CLI, for the npm install:** `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact` updates to the latest npm version, then restart DSH or trigger a profile recomposition.
- **CLI, for the GitHub install:** `dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent` (or `add github:yakumioto/dsh-workspace-superagent`) to re-resolve to the latest default-branch commit, then restart DSH or trigger a profile recomposition. A different spelling of the same GitHub source (the full URL versus the saved `github:owner/repo`) makes pnpm write the saved form back, so DSH cannot tell which package was installed and reports `ambiguous-install` ("无法从依赖变更中确定安装了哪一个包"); nothing was removed, so the plugin keeps working. See [docs/research/dsh-plugin-update.md](research/dsh-plugin-update.md) for the evidence.
- **Local `link:` install:** update the source checkout; the changed files are picked up at the next profile recomposition (for example `plugin_manager set_plugin` on the bundle row with `enabled: true`), or restart DSH. If the install path moves, remove the bundle and install it again from the new path.

DSH's plugin-page update action covers registry packages and commit-pinned Git copies only; a floating `github:` dependency such as this one has no update button.

The plugin itself also offers an update: on the configuration page, a **Plugin update** section checks the install source every 30 minutes and, when an update exists, **Update now** reloads the plugin through HMR: a floating Git install runs `dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent` to re-resolve, while an npm install runs `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@<target version> --save-exact` to install the detected target version directly (so an old dependency saved as an exact version or a range that cannot reach the new version still updates). A floating Git install (`github:owner/repo` or an https Git URL) compares `git ls-remote` HEAD with the commit recorded in the profile's `pnpm-lock.yaml` and shows the installed and latest commits. An npm install (the dependency is a version range such as `^0.16.2`, `0.16.2` or `latest`) reads that package's `dist-tags` with an HTTP request to the npm registry using the process `fetch` (routed by the DSH host's global proxy configuration; it does not need an `npm` executable on the machine, so Windows no longer reports `spawn npm ENOENT`) and compares it by semver with the installed version in `pnpm-lock.yaml` (falling back to the installed package's `package.json` version), showing the current and latest **versions**; update notes come from the GitHub Release notes of the version range where available. Lockfile and `git ls-remote` output accept CRLF line endings, so a Windows-written `pnpm-lock.yaml` still yields the installed version and commit. Under DSH Desktop the configuration page's update does not rely on `dsh` on PATH: when the host was started from `dsh-desktop-host`'s `lib/index.js`, the update uses the installation's bundled `dsh-desktop-host/lib/cli.js` (run through the Electron executable's Node mode with `ELECTRON_RUN_AS_NODE=1`), so Windows no longer reports `'dsh' is not recognized`. A local `link:`, `file:` or commit-pinned install shows "unsupported". The page also shows the last check time and any failure; a failed check keeps the installed version it read and suggests upgrading from a terminal with `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact`; the update is disabled while the configuration form has unsaved changes. If a Run or Session turn is still executing when the update is installed, the plugin does not reload itself through HMR immediately (that would cancel the running turn and interrupt a Worker): it installs the new version first, defers the reload, and reloads once after all active Runs / turns end; meanwhile the page shows that the new version is installed and waiting for the current work to finish, with no second click needed. With nothing active, the update still installs and reloads immediately as before. HMR reloads triggered by saving the configuration are not covered by this idle check (they still mark in-flight Runs as a planned stop and resume them after the next start verifies their side effects).

#### Migrating from `@local/dsh-workspace-superagent`

Older installs recorded the bundle under the local-only package name `@local/dsh-workspace-superagent`. The profile uses the package name as the `dependencies` key and the `dsh.profile.bundles` entry, so a plain `install_bundle` of the new name would leave the old dependency behind. Remove the old bundle first, then install the new one:

- **DSH plugin manager:** `remove_bundle` `@local/dsh-workspace-superagent`, then `install_bundle` `@yakumioto/dsh-workspace-superagent` (for a GitHub source install, use `github:yakumioto/dsh-workspace-superagent` as the target).
- **CLI:** `dsh plugin --profile <profile> remove @local/dsh-workspace-superagent`, then `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent` (use `github:yakumioto/dsh-workspace-superagent` for a GitHub source install).

Check the profile's `package.json` afterwards: `@local/dsh-workspace-superagent` must no longer appear in `dependencies` or in `dsh.profile.bundles`; only `@yakumioto/dsh-workspace-superagent` should remain. Any profile-level `cordis.patch.yml` row that pins the old module name (`name: "@local/dsh-workspace-superagent"`) must be changed to `name: "@yakumioto/dsh-workspace-superagent"` (or drop the `name` and keep only the `id`), otherwise the loader skips that override as a name mismatch. Restart DSH or trigger a profile recomposition afterwards.

### Configuration

```yaml
- id: workspace-superagent
  config:
    readinessPollMs: 60000                   # poll internal PRs for mergeability/CI, and re-check blocked worktrees
    pollIntervalMs: 60000                    # poll Git platforms for events (0 disables)
    autoArchiveSessions: false               # optional; hourly archive of plugin Sessions idle for more than 24 hours (off by default)
    updateRegistry: https://registry.npmjs.org  # optional; npm registry queried for npm install update checks (default npmjs)
    prompts:                                 # optional instruction overrides; empty = default
      worker: '...'                          # {repository} {baseBranch} {worktreePath} {branch}
      review: '...'                          # {runId} {ticketId} {ticketNumber} {ticketTitle} {eventKind}
      triage: '...'                          # {repository} {baseBranch} {worktreePath} {ticketTitle} {eventKind}
      im: '...'                              # {platform} {conversationType} {conversationId} {sender} {replyTargetRef} {text}
    workspaces:
      - workspacePath: /path/to/project        # existing directory, registered as a DSH Workspace
        forge: github                          # github (default) | gitlab | gitea
        host: github.com                       # required for gitlab/gitea (e.g. git.example.com)
        apiUrl: https://git.example/api/v4     # optional; defaults to https://<host>/api/v4 or /api/v1
        proxy: http://127.0.0.1:7890           # optional; this workspace's Git access proxy (http:// or socks5://), or { url, noProxy }
        repository: owner/name                 # repository path (GitLab: namespace/project)
        tokenRef: GIT_TOKEN                    # gitlab/gitea API token: credential ref/env var name or a direct token value (github uses gh login)
        triggerLabels: []                      # empty = an opened Issue starts a Run
        allowedIdentities: []                  # empty = any actor
        maxConcurrency: 2
        retryLimit: 3
        agentPreset: standard
        baseBranch: main
        worktreeDir: .worktrees
        sessionTimeoutMs: 86400000             # optional; turn timeout shared by every Session (default 24 hours)
        reviewExternalPr: true                 # review external PRs (prompts.review)
        approveExternalIssues: true            # default on: external authors' Issues are triaged read-only and wait for approval
        maxAwaitingApproval: 20                # no new triage Run once this many Issues await approval (0 = unlimited)
        reclaimWorktrees: true                 # reclaim delivered, clean worktrees
        release: true                          # tag + GitHub Release after a merge (default on)
        releaseWindowMs: 300000                # release window: time to batch merges (default 5 min)
        model: { provider: ..., model: ... }   # optional temporary Session model override
        bot:
          botId: my-dingtalk-bot
          platform: dingtalk                     # dingtalk | ilink
          clientId: APPKEY                       # DingTalk AppKey; for ilink the ilink_bot_id
          clientSecret: APPSECRET                # DingTalk AppSecret; for ilink the bot_token (password input on the page)
          enabled: true
```

A workspace's `sessionTimeoutMs` is the one turn timeout for plugin Sessions (default 24 hours = 86400000 ms); every Session uses it, whether started by an IM message, an Issue/PR event, a review or a release.

`approveExternalIssues` defaults to `true`: **the default behaviour changes on upgrade** — an external Issue whose creator is not the repository owner/maintainer no longer starts a work Run directly; it first gets one read-only triage Run and waits in `awaiting_approval` until the operator clicks "Approve development" on the configuration page. Setting it to `false` restores the old behaviour (external Issues go straight to a work Run, as in base v0.31.0 and earlier). `maxAwaitingApproval` defaults to `20`: once a workspace has this many Issues in `awaiting_approval`, a new external Issue starts no triage Run (triage itself costs one LLM call) until one is approved or rejected; `0` means unlimited. See "External Issue triage and approval".

`autoArchiveSessions` is the optional automatic-archive switch, `false` by default (a switch that is off by default on the configuration page). When off the plugin registers no archive timer and makes no archive call; when on it checks once an hour and archives plugin-created Sessions whose last activity is more than 24 hours old (see "Automatic archiving (optional)").

One workspace has at most one bot. Bot credentials are stored directly in the bot config (the `clientId` / `clientSecret` fields). Existing configs that still store the same values under the legacy `clientIdRef` / `clientSecretRef` names are read as the actual values; no migration is required. Bot credentials never go to tickets, logs or model context (they pass through `redact` on the way out). Git/forge credential references (`tokenRef`, `webhookSecretRef`, `webhookSigningTokenRef`) are still resolved through `ctx.credentials` (falling back to environment variables). `tokenRef` may also hold a direct platform token value (e.g. `glpat-…`); reference names and environment variable names still resolve as references (sending no token while unresolved), and any other non-empty value is used as the direct token. On the configuration page `tokenRef` is a password input; a direct token is only returned as a masked preview in describe responses and on the page (through `redact`, e.g. `glpat-***`), and saving that preview unchanged keeps the stored token.

Each workspace may configure an optional `proxy` (`http://` or `socks5://`, or `{ url, noProxy? }`; `noProxy` is a comma-separated list of hosts/domain suffixes that stay direct). The workspace's Git platform API (GitLab/Gitea REST, GitHub `gh`), polling/readiness/release, and the plugin's `git`/`gh` subprocesses for that workspace (fetch, push, ls-remote, …) use it; without a proxy nothing changes (environment variables or direct connections as before). The proxy applies only to that workspace's requests and subprocesses and never leaks to another workspace. The workspace card on the configuration page has fields for the proxy URL and the hosts that bypass it.

IM access is controlled by **pairing-code authorization**, not a whitelist. A message from a user or group with no grant is stored but not delivered to a temporary Session; the bot replies in the same conversation with a one-time code:

```
你还没有权限，请在 DSH「工作区 SuperAgent」配置页输入授权码 XXXXXX，10 分钟内有效。
```

- A direct message (`conversationType === '1'`) authorizes its sender (`senderStaffId`).
- A group message (`conversationType === '2'`) authorizes the whole group (`conversationId`, labelled with `conversationTitle`).
- Codes are short-lived (10 minutes), single-use, persisted in the storage domain, and reused for the same target while unexpired.
- An operator enters the code on the configuration page in that workspace's authorization area (owner-only admin RPC `authorize` with the workspace's `workspaceId`); grants are stored per workspace, so renaming the bot keeps them, and can be removed one by one (`revokeGrant` with the same `workspaceId`). A grant applies only to its workspace: the bot of another workspace does not admit the same user or group. The next message from an authorized user or group is handled immediately in its conversation's Session (created on first use).
- Removing the bot from the config (unbinding or removing the workspace row) deletes its durable bot record together with that workspace's grants and codes; renaming `botId` replaces the record and keeps the grants.

## Features

### IM inbound (DingTalk Stream)

Each enabled DingTalk bot connects with `dingtalk-stream`, ACKs the Stream frame synchronously with its `headers.messageId`, dedupes by that key durably, checks the workspace's authorization grants (issuing/reusing a pairing code for an unauthorized target), and handles each authorized message in its conversation's Session.

### IM inbound (WeChat iLink)

`platform: ilink` binds a WeChat personal-account bot (`clientId` = `ilink_bot_id`, `clientSecret` = `bot_token`). The adapter long-polls `/ilink/bot/getupdates` with the bot token, normalizes text direct messages (iLink has no groups), dedupes by the uint64 `message_id`, and replies with `/ilink/bot/sendmessage` carrying the inbound `context_token`. The configuration page's iLink bot row offers a **Bind with WeChat QR** login (`get_bot_qrcode` / `get_qrcode_status`, including the phone's `need_verifycode` digits) that fills `clientId` and `clientSecret` on confirmation. See [docs/research/ilink-im-capabilities.md](research/ilink-im-capabilities.md); media and group chat are out of scope.

### Temporary Sessions and triggers

Every plugin-created temporary Session follows the same lifecycle: create or resume a Session with the task's path as `cwd` (using the binding's preset and model), register it in one Session registry, deliver one prompt, wait for the turn's `turn/end` (cancelling on timeout and releasing after a grace period if the turn still has not ended), drain derived subagent Sessions and `dispose`. Every temporary Session joins its Workspace's membership after its first `turn/start` (never while blank). What started a Session only selects what it is asked to do — the prompt (`prompts.im` / `prompts.worker` / `prompts.review` / `prompts.triage`), whether the Session is bound to a Run and its queue key; every Session uses the workspace's `sessionTimeoutMs`, and there are no per-task Session types or roles. Tools decide from the Session's capabilities (an active Run, an `inboundKey`), not from a named role.

One IM conversation (`workspaceId|platform|botId|conversationType|conversationId`) reuses one long-lived Session: the first authorized message creates the Session and persists the conversation-to-Session binding in the storage domain's `im_conversations` table (Session id and current topic title); every later message resumes it with `ctx.agents.resume` and delivers only the current user message, sender and conversation, `inboundKey`, the latest base-branch snapshot and the behaviour constraints — no history block is injected. After the turn's `turn/end` the plugin only disposes the Agent (releasing memory while keeping the Session and its log); it creates no new Session. After a plugin restart the binding resumes the same Session. A Session that is archived, deleted or cannot be resumed is replaced by a new one and the binding is updated; a Session still in use (held by this or another process) is never replaced — the message stays `pending` for a later retry and consumes no attempt; an Agent the host merely keeps live and idle (for example a Session opened in the GUI) is not in use, so the plugin delivers the turn into it and does not dispose it afterwards. Direct messages of different users and different groups stay isolated. Within one conversation, a new message **interrupts** the running turn: the old Agent's turn is cancelled with DSH's legal `user` cancel cause and the interrupted message is marked `interrupted` (terminal: never retried, and its `superagent_reply` is refused); the new message goes to the head of the conversation queue and runs next in the same Session once the host ends the cancelled turn and releases the old Agent, while earlier queued messages keep their place and are still answered — nothing accepted is dropped. An older `pending` message re-delivered by a retry or replay never interrupts a running turn; it waits in arrival order. Different conversations may still run in parallel. The Session joins its Workspace's session membership after its first `turn/start` (it stays out of the membership while blank so the GUI's "New Session" cannot reuse it). Its title is `问答 · <latest topic>`, updated on the same Session: it follows a changed topic, keeps the current title for acknowledgement-only messages such as "继续", "好的" or "就这样做", carries no project name or short id, and uses the existing 80-byte truncation; no extra LLM request is made and a human rename is never overwritten. Sending `/new` in the conversation drops the binding and replies; the next message starts a fresh Session without inheriting the old context. A bound IM conversation Session is never auto-archived; a Session replaced or reset is archived normally under the rules below.

The IM conversation Session answers questions, searches/reads issues, creates issues (`superagent_create_issue`, idempotent by title; `kind: 'feature'` adds the `enhancement` label and `kind: 'bug'` adds `bug`), updates existing issues (`superagent_update_issue(number, title?, body?, labels?)`, limited to this workspace's repository — title, body and/or the complete label set; the change records a CallIntent and enters the normal event path) and replies (`superagent_reply`). When that issue is currently handled by an active Run's Session, the change (whether from `superagent_update_issue` or a human edit/comment/label on the platform) is steered into that Session at its next step boundary with `agent.steer` (the message carries `source.kind = 'user'`, so the GUI shows it as a visible steering/user message rather than a folded context injection) instead of queuing a further Run. Only events that pass admission and would otherwise wait for the ticket lock are steered; when delivery is unavailable (Session in another process, Agent released, no `steer`) the event stays pending and is merged into the next Run by `reevaluatePending` after the active Run ends. Once steered, the poller's read-back of the same change does not trigger again. Conversation history, context recovery and compaction are managed entirely by the native DSH Session mechanism. It runs with the complete tool set (`tools.restrict` is not used); the default `prompts.im` forbids editing code or files and running development commands, and directs code-change requests to an Issue created with `superagent_create_issue` plus an Issue link in `superagent_reply`. The repository ships GitHub Issue templates (`.github/ISSUE_TEMPLATE/feature_request.md` and `bug_report.md`) whose labels match the labels `superagent_create_issue` applies by kind. Run Sessions use `type · object · summary · short id` (fixed ` · ` separator, no plugin name); the type label describes what this Session is doing (not a Session type): a work Run on an Issue is `问题 · #<N> · <issue title> · <4 hex>`, a work Run on a PR is `合并 · #<N> · <PR title> · <4 hex>`, a PR review Run is `评审 · #<N> · <PR title> · <4 hex>`, an external-Issue triage Run is `分诊 · #<N> · <issue title> · <4 hex>`, and a release version sync Run is `版本 · v<X.Y.Z> · 版本同步 · <4 hex>`; the short id is the first 4 hex characters of a hash of the Run id. An IM conversation Session is titled `问答 · <latest topic>` without an object or short id. A title never exceeds 80 UTF-8 bytes: only the summary is truncated (ending in `…`), and a Run title always keeps its object and short id. Every Session joins its Workspace on its first turn. A human's own GUI sessions are never chosen as an IM conversation's Session; only when the bound Session itself is kept live by the host is the message delivered into it.

Each inbound message is persisted in the `inbound` table as `pending` / `dispatched` / `done` / `interrupted` / `dead` (`unauthorized` before a grant). A session creation failure, timeout or error turn returns it to `pending` for at most three attempts, after which it is marked `dead`; a completed turn that never called `superagent_reply` is also `dead`; a message whose running turn was interrupted by a new message in the same conversation is `interrupted` (terminal: never retried, its `superagent_reply` refused). On restart, a leftover `dispatched` message with no live temporary Session returns to `pending` (or becomes `dead` when its attempts are spent); `superagent_reply` is idempotent per `inboundKey`, so retries never send twice. `status()` and the configuration-page RPC expose the active temporary Session count and the inbound `pending` / `dispatched` / `interrupted` / `dead` counts.

### Automatic archiving (optional)

With `autoArchiveSessions: true` (off by default), the plugin checks once an hour and archives plugin Sessions whose **last activity** is more than 24 hours old. The scope is every Session the plugin created and records in the storage domain's `managed_sessions` table (however it was started: an IM message, an Issue/PR event, a review or a release); Sessions a human created in the GUI are not in that table and are never auto-archived. Sessions with an active turn or still running are skipped; activity the host reports through `workspace/session-activity` for jobs, subagents or schedules makes `archiveSession` reject the Session, so this check skips it too.

- Time basis: the host's persisted Session timestamps and events first (`sessionQuery.readSession`: the header's `createdAt` and every event's `time`; or a live Session's header `createdAt`); when the host cannot provide it, the plugin's own record is used (Session creation, `turn/start`, `turn/end` and disposal). Only Sessions idle for **more** than 24 hours are archived; anything within 24 hours stays untouched.
- Archiving goes through the host's `workspaceRegistry.archiveSession(sessionId)` (without `stopActivity`): it only adds the Session to the archive set and never deletes Session logs, messages or Workspace membership. An archived Session can be manually unarchived from the GUI's archive list, and the plugin does not archive it again on later checks.
- The timer starts and stops with the plugin and is `unref()`ed. When the option is unchecked no archive timer is registered and no archive call is made; triggering a check manually archives nothing either. After a restart no catch-up run is needed: the next hourly check applies naturally.
- Disposing a Session after its answer is not archiving (the temporary-Session lifecycle of ADR 0014 is unchanged); an IM conversation Session stays unarchived after it answers. A bound IM conversation Session is skipped by the automatic archive, like the current development Session of an open internal PR; a Session no longer bound after `/new` or a replacement is archived normally under the rules above.

### Git polling

`pollIntervalMs` (default 60 s): the plugin calls the platform API itself (`issues?since=/updated_after=`, comments, reviews of tracked non-terminal PRs, CI of their head commits), diffs each Issue/PR against the last snapshot, and turns the changes into the same normalized events as before, stored once per stable event id. Tickets update on the next poll; Runs only start when admission passes. The first poll records a baseline of open Issues/PRs instead of replaying old activity; however, an open Issue this workspace created with `superagent_create_issue` (confirmed CallIntent) that still has no Ticket is not history: even when it was created before the baseline, the next poll emits one `issue_opened` and admission decides whether a Run starts; failures keep the cursor and back off (2× per failure, capped at 15 min). No inbound route is registered and no webhook secret is needed. GitHub uses the `gh` login (classic token / App token; check runs are not available to fine-grained PATs), GitLab needs `api` (write) scope, Gitea needs `read:issue` + `read:repository` (and write scopes). Closed Issues and merged/closed PRs are terminal: they are no longer tracked and their reviews and CI are no longer requested (a `processed` Issue is still open and stays tracked); a reopened object reappears in the platform list and is tracked again. Workspaces poll in parallel, one poll per workspace at a time, so a slow or failing workspace cannot hold up the others.

### Admission

Admission is made by pure rules in `lib/core/ticket-logic.js`: trigger labels (empty = no gate, so an opened Issue starts a Run), allowed identities, ticket state/lock, branch lock, workspace concurrency and retry limit.

A new comment on an open Issue admits a Run from `waiting_external`, `processed` or `needs_human`, and reopening the Issue admits it from `needs_human` (other events and labels do not; closed Issues never start automatically; a `needs_human` reached by exhausting the retry limit is still refused with `retry-limit` and recovers only through an operator requeue), clearing the wait state and the `processed` marker. The Worker prompt includes the Issue's recent comments (up to 20), so merging several pending events into one Run does not lose intermediate comments.

### External Issue triage and approval

Who can send an Issue straight to development is decided by **the Issue's creator**, never by whoever comments later:

- Straight to a work Run: `source.kind === 'im'` (created by an authorized IM user through a conversation), `source.kind === 'agent'` (created by the plugin or a Worker), an external Issue whose creator is the repository owner/maintainer (`source.trusted === true`), and legacy Tickets that already had a work Run. Platform decision: GitHub uses the Issue's `author_association` (`OWNER` / `MEMBER` / `COLLABORATOR` trusted, `CONTRIBUTOR` / `NONE` etc. external); GitLab checks project membership `access_level >= 30` (Developer and above); Gitea checks the repository owner or a collaborator permission (`write` / `admin`); a missing member record, a failed lookup or a 404 is external. The decision travels in the snapshot as `ticket.source.trusted`, and member lookups are cached.
- Every other external Issue starts no work Run. Its first trigger creates one read-only triage Run (`purpose: 'triage'`) — no branch, no development worktree, only a detached snapshot of the base branch (`.worktrees/base-<commit>`, the same snapshot IM uses, released when the Run ends) to read code; the prompt (`prompts.triage`) asks it to read the Issue title, body and comments, judge whether it is a clear, actionable request, what is missing and the approximate scope, and write a short reply for the author.
- When the triage Run ends, the plugin posts one Issue comment derived from the Run report (CallIntent `superagent_triage_comment`; an identical conclusion and reply text is posted once; its `commentId` suppresses the poller echo as `self-event`, so the comment never re-triggers anything), records the conclusion (`verdict` / `summary` / comment id and url) on the Ticket's `triage`, and moves the Ticket to **`awaiting_approval`**. A triage Run that fails, is interrupted or has no report moves the Ticket to `needs_human` (it consumes no work retries); the operator's "Requeue" runs another read-only triage.
- While the Ticket is `awaiting_approval`, ordinary comments, edits and labels on the Issue start neither a work Run nor another triage. The configuration page's Overview **Inbox** ("Approval" type) lists title, author, triage summary and Issue link with "Approve development" and "Reject" buttons (admin RPCs `approve` / `reject`, `{ ticketId }`). **Approve** sets the Ticket back to `tracking`, records `approval.at`, and creates a work Run on the Issue branch (`agent/issue-<N>`) — the branch and worktree are created only after approval; **Reject** moves it to `rejected`, where it never starts a work Run by itself again.
- **No comment is an approval**, whether the commenter is the owner/maintainer or the external author: a `rejected` or closed-then-reopened Issue only runs another read-only triage and returns to `awaiting_approval` on a comment or reopen — no worktree, no direct development. Owner/maintainer comments on an Issue that is already being developed still steer into the live Session as before, unrelated to approval. An operator "Requeue" of an external Issue in `needs_human` also only triages again and never bypasses approval.
- Triage is resource-limited: concurrency and queueing use the workspace `maxConcurrency`; a triage Run's turn timeout is `min(sessionTimeoutMs, 10 minutes)` (at least 1 minute); `maxAwaitingApproval` caps the number of Issues awaiting approval, and past the cap a new external Issue starts no triage (`approval-limit`); triage failures do not count against the work Run retry limit (`failureCount` excludes `purpose: 'triage'`).
- **Relation to `allowedIdentities` and `triggerLabels`**: both are admission gates that apply before the trust decision. With a non-empty `allowedIdentities`, an event actor outside the list is refused outright (`actor-not-allowed`), for external Issues and maintainer comments alike; with a non-empty `triggerLabels`, the Issue must carry one of the labels before it can be triaged or worked. After passing both gates an external Issue gets a read-only triage Run, and only approval turns that into a work Run. With `approveExternalIssues: false` the approval gate is off and an external Issue takes the same direct work path as a maintainer-created one.
- **Shared triage and development Session**: one Session per Issue. The Session a triage Run creates (title `分诊 · #<N> · <title> · <short id>`) is resumed with `ctx.agents.resume` (same `sessionId`) by a later re-triage and by the approved work Run, not replaced; the approved work Run moves the Session's `cwd` to the new development worktree, delivers a work prompt that says the triage phase is over and development is now approved, and retitles the Session from the plugin's own triage title to `问题 · #<N> · …` (a human rename stays). An archived or unresumable Session falls back to a new one. Triage's "read-only" is a prompt convention, not a tool restriction (as for every temporary Session); after reuse the same Session moves from read-only to development.

### Processed marker

An Issue whose linked PR passes CI and has no merge conflict is marked `processed` — comment on the Issue, label `已处理`, and a reply to the IM conversation that created the Issue (IM-created only; a developer-created Issue just gets comment + label). The Issue is never closed by the plugin: the PR body carries `Closes #<n>`, so the platform closes it when a human merges. Readiness is checked on PR events and by a poll (`readinessPollMs`). When release is on, readiness also checks that the version in the top-level `VERSION` file at the PR head is strictly higher than both the base branch's current `VERSION` (`main`) and the latest `vX.Y.Z` tag (the v0.0.0 baseline when no tag exists); a PR that does not raise it is not marked ready, gets one comment on the PR (naming the current version, the base version and the latest tag), and starts a version-bump Run on its branch (`pr_version_missing`). A release version sync PR (`release/vX.Y.Z` branch) is exempt. An Issue with an active Run is not marked `processed`; comment admission clears the marker, and readiness marks it again once the new work is ready (comment and label writes are deduplicated through CallIntent, so the same comment is never posted twice).

### Conflict repair

When that poll finds an internal PR with a real merge conflict, it ingests a synthetic `pr_conflict_detected` event (id bound to the PR head and base commits) which starts a work Run on the PR branch asking the Worker to merge the base branch and resolve the conflict. Repeated polls of the same head/base are deduped; a new head or base asks again. A conflict reported for a superseded head is ignored.

### Automatic base sync for open PRs

Parallel PRs fall behind their base branch. The readiness poll also reports whether an open internal PR is behind its base branch (`behindBase`); when it is, the poll ingests a synthetic `pr_base_sync` event (id bound to the PR head and base commit) that starts a work Run on the PR branch asking the Worker to merge the latest `origin/<baseBranch>`, resolve conflicts, run the project checks and push; the push makes the platform run the PR's CI again. Repeated polls of the same `(head, base)` are deduped by the router, a new head or base asks again, and a merged or closed PR is no longer tracked. Only internal PRs (`source.kind === 'run'`) are synced; external PRs are never modified on their branch (a conflicting or behind external PR gets a comment asking its author to update it, see “External PR review” below) and release version sync PRs (`release/vX.Y.Z`) are exempt. An unresolved conflict falls through to the `pr_conflict_detected` flow, a failing CI to `pr_check_failed`, and a passing PR waits for a human merge. The merge is done by a Worker Run rather than the platform update-branch API (GitLab has no equivalent REST endpoint, and GitHub's API answers 422 on conflict, which still needs a Worker to resolve it).

Platform support: GitHub via the compare API (`behind_by > 0`; not `mergeStateStatus=BEHIND`, which only appears under a strict branch-protection ruleset, and `baseRefOid` is the recorded base rather than the branch tip, so the current base head is read separately); GitLab via the MR's `diverged_commits_count > 0`; Gitea via pull `merge_base` differing from `base.sha`. A failed read or a platform that does not return the field degrades to `null` (unknown), which never triggers a sync; the readiness poll then only reacts to a reported conflict and the Worker prompt still asks the Worker to merge a base older than `origin/<baseBranch>`.

### Run / Worker

While an internal PR is open, Issue follow-ups, review changes, CI repairs, conflict resolution, base sync and version fixes use `ctx.agents.resume` to restore the PR creator’s Session. The plugin checks the workspace, repository, branch and worktree, remounts tools and sets the working directory. Each Run has its own report and releases its Agent at the end. Branch locks and pending events still serialize the work.

Automatic archiving skips the current development Session of each open internal PR. If the operator archived the Session, or resume fails before delivery with no other live owner, the plugin starts a fresh Session. Once that turn completes, subsequent Runs resume the replacement. Closing or merging the PR ends reuse through that PR. External PR reviews and release Runs still start fresh Sessions; each IM conversation reuses its own Session (ADR 0023).

### Base branch sync

The plugin never `pull`s, `checkout`s or `reset`s the user's own checkout (it may hold uncommitted changes or be on another branch). When needed it runs `git fetch origin <baseBranch>` through the workspace `proxy` to update the `origin/<baseBranch>` ref:

- **Work Run**: every Run fetches before preparing its worktree (concurrent fetches in one workspace share one in-flight request). A new branch's `baseCommit` is the latest `origin/<baseBranch>` commit, stored on the Run and Worktree records; an existing branch worktree is fetched again, and the Worker prompt states `origin/<baseBranch>` and the worktree base commit so it can merge the latest base. A failed fetch is never treated as success: it is logged, explicitly falls back to local `HEAD`, and is recorded as `baseSync` (ok / source / commit / error) on the Run and Worktree and in the Worker prompt.
- **IM conversation Session**: fetches at the start of each message (reusing the last result for 60 seconds per workspace) and uses the **snapshot worktree** option (read-only by prompt convention, not enforced): a detached worktree at `origin/<baseBranch>` under `.worktrees/base-<commit>` is created or reused. The Session `cwd` stays the workspace path; the prompt gives the snapshot path, the workspace local `HEAD`, `origin/<baseBranch>` and their ahead/behind relation, so the Session reads the latest base code from the snapshot and a long-lived Session always analyses the latest base instead of a reclaimed snapshot. Snapshot paths are content-addressed by commit, so refreshing to a newer base never mutates an older snapshot; concurrent snapshot refreshes are serialized per workspace with a lock. The hold belongs to the current inbound message, not the Session: it is released when that turn's Agent is disposed; once the last holder is gone and the snapshot is clean with no live Session pointing at it, the snapshot is reclaimed. On a fetch or snapshot-creation failure the prompt states that specific failure and that the workspace may be out of date.

### Plugin tools for Workers

`superagent_push`, `superagent_create_pr`, `superagent_comment` (echo-suppressed comment) and `superagent_report` are available to Workers, but nothing is enforced: a Worker may equally use `git push`, `gh pr create` (or `glab mr create` / `tea pulls create`) and the rest of its shell. A PR whose head branch is a work Run's branch is internal (`source.kind = 'run'`, linked to the Issue) even without a CallIntent. Every Worker and IM-triggered temporary Session run with `danger-full-access` and the complete tool set; `approval` policy is `never` so an unattended Run never blocks.

### Prompts are configuration

`prompts.worker`, `prompts.review` and `prompts.im` in the plugin Config override the built-in instruction text; the page shows the effective prompt (the built-in default when unset), lets the operator edit it or restore the default, and an empty value falls back to the default. Values equal to the current default are not persisted. These keys are task instructions (doing a Run's work, reviewing a PR, answering an IM message), not Session types or timeout configuration. Behaviour that used to be enforced by tool restrictions (merging left to a human, PR conventions) lives only in these prompt texts.

### External PR review

An external PR ticket is reviewed on a detached tree pinned to the reviewed commit, with the same full access and tools as any Worker; what the review should do and not do is stated by `prompts.review`. Its events never grant write access to the branch.

The readiness poll also inspects open external PRs in workspaces that enabled `reviewExternalPr`: when such a PR conflicts with its base branch or is behind it (`behindBase`), the plugin leaves the branch untouched and starts no Run for it; it posts a PR comment telling the author to merge the latest base branch and resolve the conflicts (the comment names the target branch, e.g. `main`). The comment is recorded in the CallIntent ledger (`superagent_external_pr_comment`) and deduped per `(PR, head)` only: on the same head it is posted once however often the base branch moves or whether the state switches between conflict and behind; it is posted again only when the PR has a new commit (new head) and is still conflicting or behind. A PR that passed review and then conflicts because its base moved is notified too; draft PRs are skipped. Once the conflict is resolved (a new head), the existing `pr_synchronized` event triggers a fresh read-only review.

When a review Run ends, the plugin automatically posts a review-conclusion comment on the PR from the Run report (the Worker does not have to call `superagent_comment` itself): it names the reviewed commit, the verdict (passed / issues found / waiting for information), the report's key points, the concrete findings and next steps when there are any, and says which commit was reviewed when the PR head has moved since. A passing review still gets a short passing conclusion. The comment is recorded as a CallIntent (`superagent_review_comment`, with `expectedExternal` and `runId`): the same PR, reviewed commit and conclusion summary is posted once, a review of a new commit posts a new conclusion, and the `commentId` also drives `self-event` echo suppression, so the plugin's own review comment never starts another review Run. A review Run still posts comments only and never gets write access to the branch.

`self-event` only suppresses the plugin's own comment/review echoes (by the CallIntent commentId and the logged-in account); it does not suppress an external PR's review triggers (`pr_opened`, `pr_synchronized`, `pr_reopened`): even when the gh login is the PR author, an external PR opened by that same account enters a read-only review. For an existing external PR whose review trigger was wrongly suppressed as `self-event` before this fix, an operator can call the owner-only admin RPC `review` with `{ ticketId }` to explicitly start a `purpose=review` Run pinned to the ticket's current `headSha`; it grants no branch, and a merged PR can still be reviewed retrospectively.

For example, to review PR #119's ticket (`<workspaceId>|yakumioto/dsh-workspace-superagent|pr|119`), call it with the configuration page's session cookie:

```bash
curl -sS -b cookies.txt -H 'content-type: application/json' -X POST \
  https://dsh.mioto.me/workspace-superagent-admin/review \
  -d '{"type":"client-request","rpcId":"review-119","method":"review","payload":{"ticketId":"<workspaceId>|yakumioto/dsh-workspace-superagent|pr|119"}}'
```

The HTTP body is the RPC envelope `{ type: 'server-response', rpcId, result: { ok: true, value } }`; on success `result.value` is `{ reviewed: true, ticketId, runId }`; a refusal returns `error.code` `superagent/review-refused` (`details.reason` says why: `not-external-pr`, `review-disabled`, `needs-human`, `ticket-busy`, `no-head`) or `superagent/ticket-missing`.

### Human merge

A poll sees the merge/close and updates the PR ticket (`closed`/`merged`). Every plugin-managed directory under `.worktrees/` has a lifecycle end and is reclaimed with `git worktree remove` once that end is reached and it is safe (never `--force`; `git worktree prune` runs first):

- **Worker worktree**: reclaimed when the branch is delivered (merged PR), when its PR is closed unmerged, or when its Issue is closed with no PR (commits stay on the branch ref). A failed or unpublished worktree whose Issue is still open keeps its scene for a retention window (`WORKTREE_RETENTION_MS`, 7 days) to allow retry/inspection, then is reclaimed. A dirty tree is never reclaimed, and branch refs are never deleted.
- **Review worktree**: reclaimed when the reviewed PR is merged or closed.
- **Release worktree**: reclaimed when the version sync PR has been merged and the release finished (`released`/`no_release`/`blocked`), or when the version PR is closed unmerged (a retry Run recreates the tree); kept while the version PR is open.
- **Base snapshot**: reclaimed after the last IM Session reading it is disposed; kept while another live IM Session points at it.
- **Legacy leftovers**: the periodic reclaim sweep (and Run end, Session disposal, merge/close events) adopts directories that have a git registration under `.worktrees/` but no durable record (`createdAt` from the directory mtime) and reclaims them by the rules above; directories left by older versions need no manual cleanup. A record whose directory is missing becomes `reclaimed` after `git worktree prune`.

Reclamation always keeps its safety constraints: no queued/running Run, no live Session (other than a subagent) pointing at the directory, no uncommitted changes, no other open ticket depending on the branch; a refused `git worktree remove` keeps the tree and marks it `unknown`. A Worker's derived subagent Sessions are drained when its Run ends and never hold a worktree; a blocked worktree is re-evaluated when a Session is disposed and on the periodic reclaim sweep.

### Post-merge release

`release: true` (default on, per workspace): when a human merges an internal PR into the base branch, the merge joins a **release window** (`releaseWindowMs`, 5 minutes by default, configurable per workspace; `0` releases immediately). The window starts at the first merge and later merges do not extend it; when it closes the plugin creates one tag and one platform Release (GitHub Release / GitLab Release / Gitea Release) for every merge in the window, with notes listing every PR and its linked Issue since the previous released window (including PRs from windows that closed as `no_release`, in merge order, once per PR; version sync PRs are not listed), so every PR in the tag's range appears in the Release that covers it. Each PR declares its concrete version in the top-level `VERSION` file at its merge commit (strict `X.Y.Z`; an optional leading `v` and surrounding whitespace are normalized; tags are `vX.Y.Z`, the v0.0.0 rule); a declaration above the latest `vX.Y.Z` tag is a bump, while one at or below the latest tag is not. The window target is the highest declared version among its PRs that is above the latest tag (versions taken by an existing tag or reserved by an earlier unfinished window are skipped, unless the window's last merged commit already declares that version, which is then released directly rather than bumped). For example, a PR declaring 0.14.1 merged at 10:00, one declaring 0.15.0 at 10:01 and one declaring 0.14.1 at 10:03 compute the target `v0.15.0` at 10:05. When no PR declares a version above the latest tag, the window closes as `no_release` without a version sync PR, tag or Release. When the target is above the latest tag, if the last merged commit already declares it in `VERSION` (and `package.json`, when present), the plugin tags it directly; otherwise the window enters `version_pr`: a Worker Run on the fixed branch `release/vX.Y.Z` updates `VERSION` (and `package.json`, lockfile and other version files per repository convention), commits and opens a version sync PR. A human merges that PR, and the plugin tags **its merge commit** with the version declared by `VERSION` at that commit (never recomputed after the merge), creating the Release. A version sync PR is a release PR and never joins a new release window. A missing or invalid `VERSION` is commented on that PR once (naming `VERSION`) and falls back to a patch bump instead of blocking the window; `package.json` is never used as a fallback version source. Readiness still reads the PR head's `VERSION` before the merge as an early warning (see Processed marker), not as a merge gate. Every write goes through a durable window record (`open → pending → version_pr → tagged → released`, or terminal `no_release`, or `blocked` when a version sync PR exhausts its retries with a remaining bump), so a restart or retry resumes a half-done release, reuses an already-open version sync PR instead of creating another, and never duplicates a tag or a Release; a version sync PR that exhausts its retry limit re-judges the window against the latest tag (no bump closes as `no_release`, otherwise it stops in terminal `blocked` with its error, releasing its reserved version and no longer blocking later windows, and a leftover exhausted record is recovered on the next tick); it never creates a tag whose version disagrees with `VERSION`/`package.json` at the tagged commit (a mismatch stops the window in `version_pr` without a tag and records/comments the reason), and a tag at another commit is never moved (a taken version moves the window to the next available patch through a new version sync PR). Windows are released in order: a business PR merged while a version PR is open opens a later window that waits for the earlier release before computing from the new tag. Turn `release: false` off in the workspace card to disable it.

### Recovery

On start, a Run left `running` becomes `interrupted` (ticket `needs_human`) after unconfirmed PR/comment intents are reconciled against the platform; pending inbound IM messages are re-delivered; queued Runs resume. A Run interrupted by a planned plugin stop (a configuration save reloads the plugin) is marked `interruptedBy: shutdown`; the next start automatically requeues it once it confirms the Run left no unconfirmed external action, while crash recovery still leaves the ticket in `needs_human`. A `needs_human` ticket appears in the panel's Overview **Inbox** (type “Needs a human”): an operator can requeue it after checking the platform, or recover it with an Issue comment or reopen.

### Configuration page

The bundle also ships a browser half (`client.js`, declared as `dsh.client`). It registers the **Workspace SuperAgent** page as a global main panel with a sidebar entry (`main` key + `sidebar.panellist` row, order 15, all under the id `workspace-superagent`), which is its only entry; the DSH Settings page has no duplicate section. The page has a sticky header: the **Overview / Workspaces / Settings** tabs on the left and, on the right, a refresh icon button and an **Add workspace** button (hidden on Settings). All tabs share one draft and the save/discard bar appears only while there are unsaved changes or a save is in flight; selecting the sidebar row opens it without binding a Session. **Overview** opens with a summary row (ready state plus running, queued, follow-up and bound-workspace counts), then a merged **Inbox** list (with a type filter: all / approval / needs a human / waiting for input) and a **Workspace status** table (one row per enabled workspace with its title and repository, its IM bots with state dots, and its running/queued counts; clicking a row jumps to the Workspaces tab with that card expanded). **Workspaces** cards fold their fields into **Network and credentials**, **Triggers and approval**, **Model and execution** and **Cleanup and release** sections; **Settings** orders poll interval, automatic archiving, prompts and plugin update, with prompts collapsible per role and their available placeholders listed.

The page:

- reads the effective config and the registered workspaces through the authenticated Connection RPC channel `/workspace-superagent-admin`;
- shows a ready-state summary (running, queued, follow-up and bound workspaces) and a merged **Inbox** on Overview: an external Issue awaiting approval shows its title, author, triage summary and Issue link with "Approve development" and "Reject" buttons (rejecting after a confirmation), while `needs_human` and waiting-for-input tickets show the wait reason and a "Requeue" button (`needs_human` asks for confirmation first); the **Workspace status** table lists each enabled workspace with its title and repository, its bound IM bot's ID/platform/run state with a state dot (or "No IM bot bound") and its running/queued counts; and whether each credential reference or direct token is configured (never the secret value);
- edits the poll interval, the **Automatic archiving** switch (off by default; when checked, an hourly archive of plugin Sessions idle for more than 24 hours), the four editable prompts (worker / review / triage / im), the **external Issues need triage and approval** switch and awaiting-approval limit and workspace rows (forge, repository, token reference or direct token, trigger labels, concurrency, agent preset, model override, IM bot binding with direct `clientId`/`clientSecret` fields, the secret shown as a password input, an iLink **Bind with WeChat QR** login that fills those two fields, and the **Tag and release after merge** toggle, on by default) as one complete draft and saves it through the Host's `configEditor.edit`, which validates the Config schema, writes the profile patch and restarts the plugin;
- chooses each workspace row's DSH workspace from a dropdown of the registered DSH Workspaces, labelled by their DSH titles; a saved path that is no longer registered stays selectable so it is never silently cleared;
- manages IM authorization **per workspace**, inside each workspace card: a collapsible authorization area with an authorization-code input plus **Add authorization** button (calls the owner-only admin RPC `authorize` with that workspace's `workspaceId`) and that workspace's list of authorized users and groups, each removable (`revokeGrant` with the same `workspaceId`). Grants of different workspaces are never mixed: a grant authorizes only its own workspace's bot, and a code issued by one workspace's bot cannot be redeemed for another workspace;
- picks the model override from the DSH model catalog (`ctx.remote.models.catalog()`, the same catalog as DSH's own model selector): one dropdown grouped by provider, an empty "follow the host default" choice that removes the `model` key, and a reasoning-effort dropdown when the chosen model offers efforts (choosing "default" clears `reasoningEffort` to the model's default). A saved provider/model that is no longer in the catalog stays selected and is kept on save, with a warning; when the catalog, or one provider's part of it, cannot be read the page says so and keeps the saved value;
- guards saves with a revision hash and surfaces schema/conflict errors;
- shows a **Plugin update** section on the Settings tab: Git installs show the installed and latest commits, npm installs show the current and latest versions; the last check time, and for an available update the new version and update notes (for Git installs sourced from GitHub Releases between the installed and latest commits, or commit summaries when no Release exists), **Check for updates** and **Update now** (see [Update](#update)); while a freshly installed version is still waiting for the idle window, the section shows that a reload is pending.

The IM bot block has an explicit **Remove bot** button (and the bind switch) to unbind it. Removing a workspace row disables its durable binding at the next start (tickets and run history stay); removing the bot deletes its durable bot record and that workspace's grants and codes, so it disappears from the overview immediately. Renaming a workspace's `botId` replaces the old bot record and keeps the grants. Binding the same platform + `botId` in two workspaces is still refused. A field the page does not show (`ghCommand`, and a model's `reasoningEffort`) keeps the value the raw row carried.

Saving a config restarts the plugin (the Config has no volatile fields); runs in progress are marked as a planned stop and resumed after the restart once their side effects are verified with no unconfirmed external action; otherwise the ticket stays in `needs_human` for a human. The RPC channel requires an authenticated owner Peer. Admin RPC endpoints: `describe`, `status`, `save`, `requeue`, `review`, `authorize`, `revokeGrant`, `checkUpdate`, `updatePlugin`, `ilinkQrStart`, `ilinkQrStatus`, `ilinkQrVerify`, `ilinkQrCancel`. The four `ilinkQr*` endpoints run the WeChat iLink QR-code login; an unknown session is refused with `superagent/ilink-qr-unknown`. `describe` includes the plugin update snapshot (`update`: supported, kind (`git` or `npm`), current, latest, available, checkedAt, error, plus version, tag, notes and notesSource for the remote update — for Git installs the version comes from the remote `VERSION` and the notes from GitHub Release notes between the installed and latest commits, falling back to commit summaries when no Release exists; for npm installs current/latest are versions, version is the latest version and the notes come from the matching GitHub Release notes) and `checkUpdate` / `updatePlugin` return the same snapshot; `updatePlugin` rejects with `superagent/update-unsupported` for an install that is neither floating Git nor an npm version and `superagent/update-failed` when the update command fails. `describe` and `status` report grants per binding (`status.bindings[].grants`) rather than as one global list; `authorize` and `revokeGrant` accept an optional `workspaceId` that scopes the operation to that workspace (a code from another workspace is refused with `superagent/code-workspace-mismatch`, and a grant not in that workspace with `superagent/unknown-grant`). Without `workspaceId` the endpoints keep their previous behavior.

### Known limitations

- Gitea 1.22 has no CI-status webhook, which no longer matters: CI is read via the commit status API on every poll; failed CI on Gitea does trigger a repair Run now. Its combined commit status is read on the readiness poll.
- Readiness needs a review approval where a project requires one; the plugin only checks CI and merge conflicts.
- GitLab core flow is verified on a real local GitLab CE 17.10.0; a stub harness remains for offline regression.
- Comment-result reconciliation after a crash is conservative: an unconfirmed comment stays `unknown` (never posted twice) rather than being searched for on the platform.
- Real GitHub API and real DingTalk gateway are not exercised by the integration harness (fake `gh`, injected IM; the gateway was verified in stage 0).
- WeChat iLink has no group chat and only text items are handled (media is skipped); binding uses the QR-code login on the configuration page.

## Contributing

Issues and pull requests are welcome.

### Issues

- Use the repository's GitHub Issue templates: `.github/ISSUE_TEMPLATE/feature_request.md` (feature) and `bug_report.md` (bug); their labels match the labels `superagent_create_issue` applies by `kind`.
- The project uses the triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` and `wontfix`; see [docs/agents/triage-labels.md](agents/triage-labels.md).
- Clear reproduction steps, actual behaviour and expected behaviour speed things up a lot.

### Pull requests

- Read [AGENTS.md](../AGENTS.md) first: it contains this project's autonomous-development conventions and domain documentation layout (`GLOSSARY.md`, `docs/adr/`, `docs/design/`). Terminology follows [GLOSSARY.md](../GLOSSARY.md); significant decisions are recorded in `docs/adr/`.
- Run `npm run check` (syntax checks + unit tests + lint) before submitting. CI runs `npm run version:check`, `npm test` and `npm run lint` on pushes to `main` and on every pull request.
- Keep changes focused: prefer the smallest correct change, follow existing patterns, and update related docs alongside code.
- If the change is a release, raise the version in the top-level `VERSION` file (see Post-merge release); after the PR merges, the release window tags and releases one version (opening a version sync PR first when the last merged commit does not already declare it), and the CI `publish` job publishes the same version to npm.

### Layout

```
VERSION               release version (the v0.0.0 rule source; package.json mirrors it)
lib/index.js          plugin entry (apply/inject/Config), surface
lib/config.js         Config schema
lib/admin.js          operator RPC (config, grants, requeue, review)
lib/update.js         plugin self-update (Git remote HEAD / npm registry version vs lockfile, dsh plugin update / add)
lib/store/            storage domain (zod) + repo access
lib/im/               IM contract + DingTalk Stream and WeChat iLink adapters
lib/forge/            GitHub/Gitea/GitLab ForgePorts + poll event synthesis
lib/core/             service, router/admission, runner, worktrees, session host, prompts, release,
                      provenance (CallIntent matching)
lib/tools/            plugin tool registration
test/                 unit tests (node --test)
experiments/stage1/   stage-1 isolated-DSH_HOME harness + fake gh
experiments/stage2/   stage-2 harness: external review, anomalies, crash recovery (README.md)
experiments/stage3/   stage-3 harness: real local Gitea e2e, real local GitLab CE e2e, GitLab stub
```

### Test and lint

Node 24.22.3 or newer is required (`engines.node` in `package.json`).

```bash
npm test        # unit tests (node --test)
npm run lint    # static checks with oxlint
npm run check   # syntax checks, unit tests and lint
```

CI runs `npm run version:check`, then `npm test` and `npm run lint` on pushes to `main` and on every pull request (`.github/workflows/ci.yml`). Lint uses the single `.oxlintrc.json` configuration at the repository root; the defaults check `lib/`, `client.js` and `test/`. `version:check` (`.github/scripts/check-version.mjs`) verifies everywhere that the top-level `VERSION` and the `package.json` `version` agree; on a pull request it also requires the PR's `VERSION` to be strictly higher than `origin/<baseRef>:VERSION` and the latest `vX.Y.Z` tag (the v0.0.0 baseline when no tag exists), failing with the current version, base version and latest tag so a `pr_check_failed` Worker can fix it. `release/vX.Y.Z` version sync branches are exempt and the push-to-main `publish` run keeps the consistency-only check; the `test` job checks out the PR head with full history and fetches the base branch and tags.

The same workflow also runs a `dsh-compat` matrix job on `ubuntu-latest` with Node 24 installed through `actions/setup-node`, verifying the plugin against 3 DSH versions: `0.3.0-rc.1`, `0.3.0-rc.5` and `0.4.0-alpha.1` — both ends of the 0.3.0 line plus the current development and runtime host. Each matrix job first installs that exact DSH version and the pnpm that `dsh plugin add` needs from npm with `npm install -g @deepseek-ai/dsh@<version> pnpm`, then runs `.github/scripts/dsh-compat.sh` with `DSH_COMPAT_SOURCE` and `DSH_COMPAT_LOGS` selecting the checkout and log directories. The script checks that `dsh --version` matches the matrix version, installs the current checkout with `file:` into a fresh `DSH_HOME` web profile, checks that the composed configuration schema reports `workspace-superagent` as `schema`, starts `dsh web --no-open`, exchanges the launch token from the startup URL for a session cookie, and calls the configuration page's `/workspace-superagent-admin/describe` RPC to confirm the plugin service is `ready` and returns its configuration. Unit tests also verify that `engines.dsh` covers every DSH version in that matrix, including prereleases. On failure the job uploads the install, DSH web and plugin debug logs as an artifact.

On pushes to `main`, the same workflow's `publish` job runs after both `test` and `dsh-compat` succeed (pull requests never publish). It first verifies that the top-level `VERSION` and the `package.json` `version` agree (`npm run version:check`), then checks whether that version is already on npm: an existing version is skipped, otherwise it runs `npm publish --access public --provenance` through npm Trusted Publishing (OIDC, `id-token: write`). The first publish must be done by a maintainer: a package that does not exist on npm yet cannot have a Trusted Publisher, so publish the release version locally with `npm publish --access public`, then register the Trusted Publisher in the package's npmjs.com settings (repository `yakumioto/dsh-workspace-superagent`, workflow filename `ci.yml`). After that, every merge to `main` that raises `VERSION` publishes a new version automatically, and the same version is never published twice. The plugin's own post-merge release flow still creates the `vX.Y.Z` tag and GitHub Release.

Unit tests cover GitHub event normalization, admission rules and ticket state, the DingTalk adapter contract (ACK-first, frame messageId dedupe), the WeChat iLink adapter contract (long-poll cursor, uint64 message ids, context_token reply), prompt assembly and the router. The stage-1 integration harness is described in [experiments/stage1/README.md](../experiments/stage1/README.md).

## License

This project is licensed under the MIT License. See [LICENSE](../LICENSE).
