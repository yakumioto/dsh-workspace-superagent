# ADR 0035 — Deliver epic #205 through the integration branch `agent/issue-205`

Date: 2026-12-30 · Status: accepted

Related: epic #205, issues #206–#211. Numbering: `0032` and `0033` are the
renumbered records in PR #213, and #213's own plan reserves `0034` for the
`experiments/` removal record, so this decision takes `0035` whatever order
the two land in.

## Context

Epic #205 is a rewrite that touches the same files six times in sequence: #206
moves the whole tree, #207–#209 type and split the host, #210 rewrites the
client, #211 migrates the tests and releases. The epic's own plan says the
sub-issues are serial and that only a file-disjoint pair may run concurrently,
because "11 branches rewriting the same files in parallel is forbidden".

Delivering that serially into `main` means `main` receives six successive
half-states of a rewrite, any of which a human might tag or a stray Run might
branch from, and each of which can conflict with a human's concurrent work.
The workspace therefore switched its `baseBranch` to `agent/issue-205` on
2026-12-30, and every sub-issue's worktree base and PR base now come from that
value instead of `main`. `main` stays untouched until a human merges the
integration branch once, at the end of the chain.

The reason this works without plugin changes is that `policy.baseBranch` is
already the single source of the delivery base. Verified against the code:

- `superagent_create_pr` uses `base ?? binding.policy.baseBranch`
  (`src/host/core/runner.js:91`), so a sub-issue PR targets the integration
  branch with no extra instruction to the Worker.
- A worktree's base commit is the resolved `origin/<baseBranch>`
  (`src/host/core/worktrees.js:127-139`), so the development branch is cut from the
  integration branch.
- CI's `pull_request` trigger has no `branches:` filter
  (`.github/workflows/ci.yml`), so a PR targeting a non-default branch still
  runs every job.
- Nothing in the plugin reads the repository's default branch: grep finds no
  `default_branch` / `defaultBranch` use anywhere under `src/`.

## Decision

1. **One long-lived integration branch, one human merge at the end.**
   `policy.baseBranch` is `agent/issue-205` for the duration of the chain;
   `main` is left alone. When all of #206–#211 have merged into the integration
   branch, a human merges `agent/issue-205` into `main` and sets `baseBranch`
   back to `main`. No repository file, prompt or ADR should assume `main` is
   being updated during the chain.
2. **Readiness is base-branch agnostic by design, not by accident.**
   `isReadyForMerge` (`src/host/core/readiness.js:17`) decides an Issue is
   「已处理」 from the PR's own state alone — open, not merged, not a draft,
   no conflict, and CI `pass` or `none` — and never compares the PR's base ref
   with `policy.baseBranch`. `merged`/`closed` are terminal and only repair a
   stale ticket (`src/host/core/processed.js`). A sub-PR that merges into the
   integration branch therefore keeps its normal lifecycle: it runs CI, it is
   marked 已处理 while it waits for a human, and it is merged. This is also why
   the chain stays traceable — #206 was marked 已处理 by PR #214 with the
   integration branch as its base.

   **A `Closes #N` in a sub-PR does not close its Issue.** GitHub applies a
   closing keyword only when the PR merges into the repository's default
   branch. PR #214 carried `Closes #206` and merged into `agent/issue-205`;
   #206 is still `OPEN` with zero `closed` events in its timeline. Expect every
   sub-issue to stay OPEN (and carry 已处理) until the integration branch
   merges into `main`, and do not read its OPEN state as "the work is not
   done" or re-open work because of it.
3. **A sub-PR is merged by a human, as before.** The integration branch changes
   the target of the merge, not who makes it. The plugin still never merges.
4. **The release step is not a normal sub-issue and must not be run against the
   integration branch without a decision.** The release task freezes
   `baseBranch: binding.policy.baseBranch` (`src/host/core/release.js:405`),
   computes the target from the commits after the latest tag on that branch
   (`src/host/core/release.js:379`), refuses a version PR that was merged into
   any other branch (`src/host/core/release.js:783`) and creates the tag on the
   merge commit. With `baseBranch = agent/issue-205` that tags a commit on the
   integration branch, and the `publish` job fires on the **tag push**
   (`refs/tags/v*`) — so npm would receive the release while `main` still does
   not contain it. #211's release must therefore wait until the integration
   branch has been merged into `main` and `baseBranch` is back to `main`, or be
   run under an explicit decision that publishing ahead of `main` is intended.
   Related: merge the integration branch into `main` with a merge commit, not
   a squash — a squash rewrites the commits, and a tag created on the
   integration branch before that merge would point at a commit that is not in
   `main`'s history. If the chain is squash-merged, run the release afterwards
   with `baseBranch: main`.
5. **The integration branch is temporary and is not a supported product
   configuration.** Nothing guarantees that a PR is based on the default
   branch, so the pattern is available to any operator; it is nonetheless a
   delivery mechanism for this epic, and the workspace returns to
   `baseBranch: main` when the chain ends. No prompt change is needed: the
   Worker prompt renders `{baseBranch}` and `origin/<baseBranch>` from
   `policy.baseBranch`, so #207–#211 behave correctly without being told the
   base is not `main`.

## Consequences

- `main` sees one merge instead of six half-states, and concurrent human work
  on `main` cannot collide with the middle of the rewrite.
- The chain stays visible: each sub-PR is still reviewed, CI-checked and
  marked 已处理 on its own Issue, so progress is readable from the Issues
  rather than from `main`'s history.
- Reviewers must remember that a sub-PR's "mergeable" state is measured
  against `agent/issue-205`, not `main`, and that `main` is deliberately
  behind for the whole chain.
- Two edits are needed by hand, and both are easy to forget: the final merge
  into `main`, and setting `baseBranch` back to `main`. Until the second one,
  every new Issue in that workspace keeps branching from the integration
  branch.
- The release caveat in decision 4 makes #211 the one step whose order relative
  to the final merge matters: publishing before `main` catches up would ship a
  version that a `main`-based consumer cannot find in history.
- Epic bodies can carry a plan that no longer executes: the epic's suggestion to
  retarget its own documentation PR #212 to `agent/issue-205` is impossible,
  because that PR's head *is* the integration branch and GitHub refuses to set a
  PR's base to its own head. Its three doc commits are already ancestors of the
  integration branch, so it is closed as superseded rather than retargeted.
- Two consequences follow from the epic ticket's own branch being the
  integration branch, and both were observed while writing this record:
  1. **Epic-level edits land without a PR review.** A run for epic #205 checks
     out `agent/issue-205`, so its commit is pushed straight onto the
     integration branch — there is no head separate from the base to open a PR
     from. Sub-issue edits are unaffected: they still arrive as PRs.
  2. **Pushes to the integration branch do not run CI.** The workflow's `push`
     trigger covers only `main` and `v*` tags (`.github/workflows/ci.yml`), so
     a direct commit on `agent/issue-205` has no run of its own; CI for the
     chain comes from the sub-issue PRs, which do run every job. Run
     `npm run check` locally for such a commit, and remember the integration
     branch is only CI-checked as a whole when it is merged into `main`.
