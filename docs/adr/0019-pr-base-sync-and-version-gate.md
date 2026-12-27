# ADR 0019 — Auto base sync for open PRs and the version-bump gate

Date: 2026-12-23 · Status: accepted · Stage: parallel PR base sync and version gate (issue #98)

Amends: ADR 0011 (the pre-merge version check also compares the base branch `VERSION`),
ADR 0015 §6 (the pre-merge early warning gains the base-branch baseline),
ADR 0017 (a stale PR branch is now synced automatically, not only when a conflict is reported)

Amended by issue #134 (2026-12-24): external PRs are never written on their branch;
a conflicting or behind external PR gets a comment notice instead of a work Run.
Amended by issue #170 (2026-12-27): a documentation-only PR (only `docs/**`, root
`README.md` / `README.en.md`, `GLOSSARY.md` and `.github/ISSUE_TEMPLATE/**`
changed) skips the version-bump requirement in CI and in the pre-merge check;
`VERSION`/`package.json` consistency still applies everywhere.

## Context

Parallel PRs cut from an old `main` stayed behind it: nothing merged the new base into
an open PR unless a conflict was already reported, and by then the conflict was only
discovered late. The merge-events-triggered `pr_conflict_detected` path exists (ADR
0009) but only reacts to `hasConflicts === true`.

The version check also had a gap. The pre-merge check (ADR 0011) compared the PR's
`VERSION` only with the latest `vX.Y.Z` tag, and CI (`npm run version:check`) only
checked `VERSION` against `package.json`. When `main` moved to `0.17.1` without a tag
yet, a PR still declaring `0.17.1` passed both checks, while merging it would not raise
the version at all. And the CI did not enforce any raise requirement, so a Worker fixing
CI saw only a consistency error, if any.

## Decision

1. **Every open internal PR that is behind its base branch gets the latest base merged
   in automatically.** The readiness poll (`viewPr`) reports a new `behindBase` fact
   (`true` / `false` / `null` = unknown). When `true`, the poll ingests a synthetic
   `pr_base_sync` event (a PR work trigger, same pattern as `pr_conflict_detected`),
   whose `providerEventId` is bound to `(PR, head commit, base commit)`. The router
   dedupes the same `(head, base)` pair; a new head or a new base asks again. The
   Worker Run runs on the PR branch and merges `origin/<baseBranch>`; pushing the
   branch makes the platform run the PR's CI again. A conflict the Worker cannot
   resolve surfaces as `hasConflicts === true` and goes through the existing
   `pr_conflict_detected` flow; a failing CI goes through the existing
   `pr_check_failed` flow. Once the PR is merged or closed, the poll stops tracking it.
   Only internal PRs (`source.kind === 'run'`) are synced; external PRs are never
   written on their branch — as amended by issue #134, a conflicting or behind
   external PR instead gets one PR comment asking its author to merge the latest
   base, deduped per `(head, base)` through the CallIntent ledger and skipped for
   drafts. Release version sync PRs (`release/vX.Y.Z`) are exempt.
2. **The merge is done by a Worker Run, not the platform update-branch API.** The three
   platforms differ: GitHub `PUT /pulls/{n}/update-branch` answers 422 on conflict and
   GitLab has no equivalent REST endpoint at all; both would still need a Worker to
   resolve a conflict. The Worker path is uniform, runs through the same worktree/base
   fetch (ADR 0017) and prompt as other PR repairs, and the Worker can run the project
   checks before pushing.
3. **Platform support and explicit degradation.** `behindBase` comes from:
   - GitHub: `GET /repos/{repo}/compare/{base}...{head}` → `behind_by > 0`.
     `mergeStateStatus = BEHIND` is not used because GitHub only reports it under a
     strict branch-protection ruleset, and `baseRefOid` is the PR's recorded base, not
     the branch tip; the current base head is read separately for the event binding.
   - GitLab: MR `diverged_commits_count` (requested with
     `include_diverged_commits_count=true`) > 0.
   - Gitea: pull `merge_base` differs from `base.sha`.
   A failed read stays `null` (unknown) and never triggers a sync. A platform that
   does not return the needed field degrades to no automatic base sync for that PR;
   the readiness poll keeps waiting for a reportable conflict, and the Worker prompt
   still asks the Worker to merge `origin/<baseBranch>` when its base is older.
4. **The pre-merge version check compares the PR's `VERSION` with both baselines.** The
   PR version must normalize to strict `X.Y.Z` and be strictly higher than the base
   branch's `VERSION` **and** every `vX.Y.Z` tag (the v0.0.0 baseline when there is no
   tag). Failure keeps the Issue out of `processed`, posts one PR comment naming the
   current version, the base version and the latest tag, and starts the existing
   `pr_version_missing` version-bump Worker Run. Its event id now also includes the
   base version, so a base branch move re-checks. Because the base may have moved
   while a PR waits, the check runs again after a base sync (the base `VERSION` is
   read at the base branch each poll, not cached from the previous head). A
   `release/vX.Y.Z` version sync PR is exempt: it is the PR that writes the release
   version before tagging. A base `VERSION` that cannot be read degrades to the
   tag-only check, never blocking readiness on an unreadable file.
5. **CI enforces the same bump rule on pull requests.** `.github/scripts/check-version.mjs`
   keeps the `VERSION`/`package.json` consistency check for every run. On a
   `pull_request` event it also runs `checkVersionBump` (`lib/core/release.js`):
   the PR's `VERSION` must be strictly higher than `origin/<baseRef>:VERSION` and
   than the latest `vX.Y.Z` tag, failing with a clear message naming the current
   version, base version and latest tag (`v0.0.0` when no tag exists). The `test`
   job checks out the PR head with full history and fetches the base branch and tags;
   `release/vX.Y.Z` branches are exempt (they sit at the release version), and the
   `publish` job (a push to `main`) keeps the consistency-only behavior. A CI
   failure feeds the existing `pr_check_failed` Worker flow.
   **Documentation-only PRs are exempt from the bump** (issue #170): the script
   reads the PR's changed files with `git diff --name-only --no-renames -z origin/<baseRef>...HEAD`
   and, when every one of them is a pure documentation path — `docs/**`, root
   `README.md` / `README.en.md`, `GLOSSARY.md`, `.github/ISSUE_TEMPLATE/**`, as
   defined by `isDocumentationOnly` in `lib/core/release.js` — skips only the bump
   (printing `only documentation changed; version bump check skipped`) and still
   checks `VERSION`/`package.json` consistency. Any other changed path (`lib/**`,
   `client.js`, `package.json`, `package-lock.json`, `VERSION`, `cordis.patch.yml`,
   `locale/**`, `.github/workflows/**`, `.github/scripts/**`, `test/**`,
   `scripts/**`, …) keeps the strict bump rule; an empty or unreadable change list
   also keeps it (the default is "must bump"). A documentation-only PR may still
   raise `VERSION` voluntarily — the skip removes a requirement, it does not
   forbid a bump. The same rule is applied in the pre-merge check: the ForgePort
   gained `listPrFiles` (GitHub `pulls/{n}/files`, GitLab MR `diffs`, Gitea
   `pulls/{n}/files`, Gitee `pulls/{n}/files`, all paginated, including both
   paths of a rename), and `preMergeVersionCheck` returns without a comment or a
   `pr_version_missing` Run when the changed files are documentation-only; an
   unreadable file list or a port without `listPrFiles` keeps the check.
   Trade-off: a documentation-only PR merged without a bump produces no tag,
   Release or npm publish (its release window closes as `no_release`); `docs/**`
   and the root README files also ship inside the npm package (`package.json`
   `files`), so a documentation PR whose content should reach a published package
   still bumps `VERSION` by hand.

## Consequences

- An open PR that falls behind `main` gets the latest base merged in without a human
  prompt, its CI runs again, and a conflict or CI failure routes to the existing
  Worker repair. A human still merges.
- A PR whose `VERSION` is not above both the base branch and the latest tag is
  stopped before merge by the pre-merge comment/version-bump Run and by CI; the CI
  message names the values needed for a Worker to fix them.
- Base-sync and version checks are per-PR platform reads (one compare / one MR GET
  with the extra count / the pull already has `merge_base`), plus two `VERSION` reads
  per open internal PR on each readiness poll. All failures degrade to "unknown /
  skip", never to a wrong action.
- The rule is stricter than before: a PR that only matched the base branch's current
  `VERSION` (without a tag yet) no longer passes. A `release/vX.Y.Z` version sync PR
  remains allowed to sit at that version.
