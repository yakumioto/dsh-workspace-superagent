# Glossary

**Workspace** — One DSH workspace registered by path, which this plugin treats as one Git project. A workspace owns one `WorkspaceBinding`.

**WorkspaceBinding** — The durable record binding a workspace to its project (`forge`, `repository`), its `policy` (trigger labels, allowed identities, concurrency, retry limit, agent preset, base branch, worktree directory) and its Main Session.

**BotBinding** — One IM bot bound to exactly one workspace; a workspace has at most one bot. A bot serves one workspace; binding the same platform + botId to another workspace is refused. Its platform is `dingtalk` (DingTalk Stream) or `ilink` (WeChat iLink Bot, direct messages only). Its credentials are the actual AppKey/AppSecret values (`clientId`/`clientSecret`; for `ilink`, the `ilink_bot_id` and `bot_token`). An `ilink` bot can be bound by scanning a QR code on the configuration page; the scan fills those two credentials. A botId rename replaces the record and keeps the workspace's grants. Removing the bot deletes the record and its grants.

**Grant** — A durable authorization for one IM target of a workspace: a user (direct message, by `senderStaffId`) or a group (by `conversationId`). Grants are per workspace, multiple per workspace, and removable one by one. Unauthorized messages get a pairing code instead of reaching the Main Session.

**Authorization code (pairing code)** — A short-lived (10 minutes), single-use, persisted code the bot sends in reply to an unauthorized message. Entering it on the configuration page grants the sender (direct message) or the group (group message); an unexpired code is reused for the same target.

**Main Session** — The resident Session for a workspace. It answers IM messages, clarifies, queries issues and PRs, and creates Issues. It never edits code, runs development or shell commands, starts Runs, approves, or merges; a request that needs a code change becomes an Issue whose link is replied to the user. This is stated by `prompts.main`, not enforced by tool restrictions. It joins the workspace's Session list once its first turn starts, titled `SuperAgent Main · <repository>`; before that it stays out of the list so the GUI's "New Session" never takes it over.

**Ticket** — The long-lived record of one Issue or one PR, unique per `(workspace, repository, objectType, number)`. Issue and PR tickets can be linked many-to-many. A Ticket has a follow-up state: `pending`, `tracking`, `waiting_external`, `needs_human`, `closed`, `processed`.

**Processed** — An Issue whose linked PR satisfies the readiness rule: CI has passed (or the project runs no CI) and the code has no merge conflict. Marking it comments on the Issue, adds the `已处理` label, and (for an IM-created Issue) replies in the originating IM conversation. The plugin never closes the Issue itself; the PR body carries `Closes #<n>` so the platform closes it when a human merges. A reopened Issue leaves `processed` and may be processed again. A PR that conflicts is not left for a human: the plugin starts a work Run on the PR branch to resolve the conflict.

**Event** — One normalized Git platform change discovered by polling, stored once per `(workspace, providerEventId)`. A platform is GitHub, GitLab or Gitea; each has its own ForgePort adapter and poll fetcher. Events are synthesized by diffing an Issue/PR snapshot against the previous poll, derived from comment/review/check ids, or (for a merge conflict) synthesized by the readiness poll.

**ForgePort** — The plugin's platform-neutral Git interface (createIssue, searchIssues, getIssue, createPr, findPrForBranch, viewPr, comment, addLabel, pollOpenObjects, pollChanges, getFile, listTags, createTag, createRelease, findRelease, getMergeCommit). `viewPr` also reports the facts readiness needs: `hasConflicts`, `draft`, `ciState`, and the PR/base commit ids used to identify a conflict. GitHub is served by `gh`; GitLab and Gitea by their REST APIs.

**Version rule (v0.0.0)** — The project's `package.json` `version` is strict `X.Y.Z` (major.minor.patch, no leading `v`, no prerelease), and a release tag is `vX.Y.Z`. The agent developing a change picks the next version: a new feature increments the minor, a fix the patch.

**Release** — The tag and platform Release created after a human merges an internal PR into the base branch, when the workspace's `release` policy is on (default). The version is the `package.json` `version` at the merge commit (Version rule); the tag is `vX.Y.Z`. The version must be higher than every existing `vX.Y.Z` tag; otherwise the merge is blocked (no tag, no release) and the reason is commented on the PR. A durable Release record per PR (`pending`, `tagged`, `released`, `blocked`) guards each external write so a restart resumes instead of duplicating.

**Run** — One model execution for a Ticket, with a fresh Worker Session. Run status: `queued`, `running`, `succeeded`, `failed`, `cancelled`, `interrupted`, `unverified`. A Run without a Worker report is `unverified`. A Run has a purpose: `work` (Issue or internal PR) or `review` (external PR).

**Worker** — The general-purpose agent of one Run with full access (`danger-full-access`) and the complete tool set, for both a work Run and a review Run; the instructions it follows come from the configurable prompt (`prompts.worker` / `prompts.review`). It ends by calling `superagent_report`; a review Worker reads a detached review tree and may post one `superagent_comment`. The plugin enforces no command or tool restriction on a Worker or on the Main Session.

**Worktree** — A plugin-managed git worktree under `<project>/.worktrees/<slug>`. A development worktree is bound to one branch; a review worktree (`.worktrees/pr-<n>`) is detached at the reviewed commit. A worktree is retained after the Run ends; it is reclaimed automatically only when delivered and safe (merged PR, no queued/running Run, no live Session, clean tree, no open dependent ticket), never with `--force`. Merges always remain with a human.

**CallIntent** — The ledger entry recorded before an external action (issue creation, PR creation, comment). A confirmed CallIntent receipt matching the PR proves that a PR is internal; when the Worker opens the PR with the platform CLI there is no CallIntent, so a PR whose head branch is a work Run's `branch` is also internal (linked to the Run's Issue). An unconfirmed PR-creation intent for a branch is `provenance-unknown`. The PR author and body never prove provenance.

**Admission** — The decision, made by pure rules, whether an Event should start a new Run: trigger labels (empty = no gate: an opened Issue starts a Run), allowed identities, ticket state, ticket/branch locks, PR provenance and retry limit. The bot's own comment echoes are suppressed on Issues and PRs alike. Concurrency does not deny admission: the Run is created queued.

**Poll cursor** — The last successful poll start for a workspace (`pollState`), persisted so a restart resumes without replaying. Each poll asks for changes since the cursor minus an overlap window. A workspace's `pollSnapshots` hold the last observed Issue/PR state used to derive change kinds.
