# ADR 0005 — Work Runs run with full access and may open PRs with the platform CLI

Date: 2026-12-20 · Status: accepted

## Context

Two related constraints were wrong for a work Run:

1. A work Run's new Worker Session ended up in the `workspace-write` sandbox even
   though the web profile sets `permission.defaultPreset: danger-full-access`.
   The runner's `setup` appends `approval/policy = never` before the host
   `agent/created` hook runs `permissionPresets.pinInitialPermission`. The host
   only applies `defaultPreset` to a genuinely fresh session (no preset, no
   sandbox, no approval, not seeded); seeing the approval already set, it falls
   into the "partially initialized" branch, derives `custom` (workspace-write +
   never matches no preset) and fills only the missing `sandbox/mode` from the
   deployment default. The Work Run then cannot write the shared git dir or
   caches outside /tmp.
2. The guard denied `gh pr create` (and the GitLab/Gitea equivalents), forcing
   every PR through `superagent_create_pr` — yet opening a PR is something a
   Worker should be allowed to do directly. The only thing keeping internal PRs
   attributable was the CallIntent ledger, and a `gh pr create` PR has no
   CallIntent, so it would be classified external and get a read-only review
   instead of a follow-up work Run.

## Decisions

1. **Work Runs explicitly pin full access.** In `setup`, before the host's
   default-preset hook, a work Run writes `sandbox/mode = danger-full-access`
   (and, when `permissionPresets` is available, calls
   `permissionPresets.set(session, 'danger-full-access')` so the UI agrees).
   It does not rely on the host `defaultPreset`; the profile configuration is
   unchanged. `review` Runs keep their three layers: read-only preset, no
   shell/write tools, trusted base-branch AGENTS.md.
2. **`gh pr create` / `glab mr create` / `tea pulls create` are allowed.** The
   guard no longer has a `forge-pr-create` rule. Merges (git, platform CLI and
   the merge API), `git rebase` and raw `git push` remain denied; push still
   goes through `superagent_push`, base-branch pushes are refused.
3. **Provenance gains a branch rule.** When a PR event arrives and its
   `headRef` equals the `branch` of a work Run in the same workspace (for
   example `agent/issue-N`), the PR Ticket is internal: `source: { kind: 'run',
   runId }`, `branch`/`worktreeId` from that Run, and `implements` /
   `implemented-by` links with the Run's Issue Ticket. This also upgrades an
   existing external PR Ticket on a later event. The CallIntent rule stays and
   takes precedence; an unconfirmed creation intent on that branch still yields
   `provenance-unknown` and is not claimed by branch. Author and PR body text
   never prove provenance.

## Consequences

- A work Worker can use its own tooling (writes to the shared git dir, caches)
  and open a PR with `gh pr create` (or the platform equivalent); a review
  Worker is unchanged.
- A PR opened from a branch no work Run owns stays external and only gets a
  read-only review.
- The provenance rule now reads the Runs table in addition to the CallIntent
  ledger; `lib/core/provenance.js` stays pure, the branch lookup lives in the
  router.
