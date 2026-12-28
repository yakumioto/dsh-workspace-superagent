# ADR 0029 — Gitee platform and string Issue numbers

Date: 2026-12-26 · Status: accepted

Amends ADR 0003 (three Git platforms behind one ForgePort: the platform list
and `WorkspaceBinding.project.forge` grow a fourth value) and ADR 0026 (trust
by creator: Gitee's membership check). Related: issue #160.

## Context

Issue #160 asks for Gitee support through its Open API v5. Gitee differs from
the three existing platforms in ways the core model assumed away:

- **Issue ids are strings.** Gitee numbers Pull Requests with integers but
  Issues with case-sensitive alphanumeric ids such as `IL67YF`. The Ticket key,
  event ids, poll snapshot ids, branch names (`agent/issue-<n>`), worktree
  directories (`issue-<n>`), generated Issue URLs and `Closes #<n>` references
  all assumed a positive integer.
- **No `merge_commit_sha` on the PR.** A merged PR response carries
  `merged_at` but no merge commit id, while the release flow needs the merge
  commit to tag and to read `CHANGELOG` notes at that commit.
- **CI is check-runs only.** Gitee has no commit-status API; CI state comes
  from `/commits/{ref}/check-runs`.
- **No repository-wide PR comment feed.** Polling must read each tracked PR's
  comments explicitly, as GitLab already does per MR.
- **Labels must exist.** Attaching a label fails unless it was created first,
  and the label `PUT` replaces all labels while `POST` appends.
- **Runs.** Gitee accepts PR head refs at `refs/pull/<n>/head` (verified with
  `ls-remote`, including fork PRs).
- **Release creation requires a target.** `POST /releases` requires
  `target_commitish`, so the core passes the verified commit's SHA.

## Decision

1. **Add a Gitee ForgePort** (`lib/forge/gitee.js`) over
   `https://<host>/api/v5`, registered by `createForgeRegistry` and
   `defaultApiUrl('gitee', host)`. `forge` accepts `gitee`; like Gitea it
   requires an explicit `host` (no public default). Authentication is
   `Authorization: Bearer <token>` resolved through `tokenRef`. `project.forge`
   gains the enum value; the config page and admin validation accept it.
2. **Issue numbers are strings end to end.** A small shared helper
   (`lib/util/number-id.js`) canonicalizes a plain positive integer to a
   number and keeps any other non-empty identifier as a string. Ticket,
   event, poll snapshot and release item `number` fields accept
   `string | number`. Ticket keys, snapshot ids, event ids, worktree slugs,
   branch names, Issue URLs, provenance/CallIntent matching, self-created-Issue
   matching and closing/reference regexes compare through the helper. PR
   numbers stay integers. Stored records for the other platforms keep loading
   unchanged because `7` canonicalizes to the number `7`.
3. **Merge commit discovery.** When a PR is merged and Gitee reports no merge
   commit, the adapter reads base-branch commits in a 10-minute window around
   `merged_at` and matches a commit whose message carries `!<number>` (web
   merge and squash merge) or whose parents include the PR head (a merge
   commit); it falls back to the branch tip history once. The published schema
   types the list's `commit` field as a string while the API returns an object
   with `message`; both shapes are read. The merge-commit contract
   (`getMergeCommit`) is unchanged for the release core.
4. **CI and polling.** `giteeCiState` maps check-runs to the existing
   `ciState`. `pollChanges` reads Issues via `since`, repository Issue
   comments via `since`, each tracked PR's comments (filtered to the cursor
   window), approvals from the PR's `api_reviewers[].accept`, and check-runs on
   tracked internal PR heads. Both open Issue states are baselined (`open` and
   `progressing`). PR snapshots use `open`/`closed` with a separate `merged`
   flag, like the other adapters; `viewPr` keeps `merged`.
5. **Labels.** `addLabel` appends with `POST` (never replaces); a missing label
   is created once and the append retried. `updateIssue` replaces the label
   set with `PUT` only when labels are supplied.
6. **Trust by creator** follows ADR 0026: the repository owner or a
   collaborator whose permission is `admin`, `write` or `push`; a failed or
   404 lookup is external.
7. **Release creation** passes `target_commitish` from the verified commit SHA;
   other platforms ignore the extra field.

## Consequences

- The core stays platform-neutral; Gitee lives in one adapter plus the shared
  string-id helper.
- GitHub/GitLab/Gitea behaviour and stored data are unchanged.
- Some core code now compares identifiers through `number-id.js` rather than
  `Number(...)`; new comparisons must use the helper (a bare equality check
  would miss `'7'` vs `7`).
- Unverified: the adapter has not been exercised end to end with a valid token
  on a real Gitee instance (bad-token 401s were observed); Gitee-specific
  limits (pagination caps, rate limiting) apply at runtime. See the known
  limitations in `docs/guide.md` / `docs/guide.en.md`.
