# ADR 0002 — Stage 2: independent review and anomalies

Date: 2026-12-19 · Status: accepted · Stage: 2 (external PR review, events, recovery, reclamation)
Amended by: ADR 0012 (transient Sessions), ADR 0018 (worktree lifecycle ends),
issue #146 (2026-12-25: a planned plugin stop is not a crash — its interrupted Run
resumes automatically after side-effect reconciliation; `needs_human` has recovery
entry via operator requeue or an Issue comment/reopen), ADR 0036 (2026-12-30: an
Epic Session merges its own sub PRs into the Epic integration branch with
`ForgePort.mergePr`, so an observed merge is no longer the only way a branch
reaches its end — a base branch is still never merged by the plugin)

## Context

Stage 1 ran one internal flow end to end. Stage 2 adds requirement §8 stage 3: read-only review of external PRs, event dedupe/out-of-order handling, concurrency locks, crash recovery, lost receipts, failure limits and worktree reclamation (AT-04/06/07/08/10/11/12/13/14/16). Stage-0 host experiments established that `agent-instructions` follow the working directory (so a PR's own AGENTS.md reaches the model), that `read-only` + tool removal are both needed to stop writes, and that after a `kill -9` the plugin must not treat a dead turn as complete.

## Decisions

1. **A Run has a purpose.** `Run.purpose` is `work` (Issue or internal PR, full-access worktree on the Run branch as of ADR 0006) or `review` (external PR, detached tree at the reviewed commit). Both use the same fresh-Session/AgentHandle/dispose machinery. A review Run never receives a branch and its result is `unverified` if the PR head moved while it ran.
2. **Review runs on a detached tree with full access (updated 2026-12-20).** The old three layers (`read-only` preset, `tools.restrict` removal, `agent-instructions` rewriting) are removed per ADR 0006: a review Run has the same permissions and tools as a work Run. The checkout is still detached at the reviewed commit, and `prompts.review` states how to treat the PR content. Isolation is a matter of prompt and operator policy, not of tool blocks.
3. **Provenance is the CallIntent ledger or a work Run's branch.** A PR ticket's `source.kind` becomes `run` when a `superagent_create_pr` CallIntent has a confirmed receipt matching its number (or branch+head), or when its `headRef` equals the branch of a work Run in the workspace (ADR 0006; a Worker may open the PR with `gh pr create` directly). An unconfirmed creation intent for the PR's branch yields admission reason `provenance-unknown`: the event stays pending instead of starting a review or write Run. The receipt merge (`linkPrForRun`) upgrades an event-first external ticket when the receipt arrives; the branch rule upgrades an existing external ticket on any later event and links the work Run's Issue. `superagent_comment` also writes a CallIntent so its own webhook echo is recognised; Issue/PR references in a PR body create context links only.
4. **Events are deduped and versions compare only within a kind.** Delivery-id replay is a duplicate. ISO timestamps compare lexically; commit SHAs are never ordered against timestamps, so stale results are filtered by explicit rules (a check result whose `head_sha` is not the ticket head; a synchronize whose head is unchanged). A failed check/add-labels event with an older timestamp is recorded as ignored and never overwrites state.
5. **Locks include queued Runs.** A Ticket lock is any `queued`/`running` Run on that ticket; a branch lock is any `queued`/`running` Run on the same branch. Another Run on the same ticket or branch waits. `maxConcurrency` no longer denies admission: the Run is created `queued` and the pump runs it when a slot frees. Pending events for one ticket are merged into one next Run whose `triggerEventIds` lists every contributing event.
6. **Crash recovery never assumes completion.** On start, every `running` Run becomes `interrupted` (the ticket becomes `needs_human`, never auto-retried); unconfirmed PR-creation intents are looked up with `findPrForBranch` (confirmed → link the PR; unconfirmed → `unknown`), unconfirmed comments stay `unknown`. `queued` Runs stay queued. Pending inbound IM messages are re-delivered to a fresh temporary Session. **Updated by issue #146:** a Run interrupted by a planned plugin stop (configuration save reloads the plugin) carries `interruptedBy: shutdown`; on the next start, after the same side-effect reconciliation confirms no unconfirmed external action, it is requeued automatically as a new Run. Crash recovery keeps the Run without that marker and still waits for a human. A `needs_human` ticket is not terminal: an operator can requeue it, and an Issue's qualifying comment or reopen admits a new Run.
7. **Failure limits and waiting.** `failed` and non-waiting `unverified` Runs count toward `retryLimit`; a Worker reporting `waiting` does not. Once the count reaches the limit the ticket is `needs_human` with a reason; an interrupted Run is `needs_human` immediately.
8. **Worktree reclamation is opt-in-safe.** A worktree is reclaimed only when its lifecycle has ended (updated 2026-12-22, ADR 0018: merged PR, PR/Issue closed unmerged, failed branch past the retention window, review/release PR closed or released, unreferenced base snapshot), no queued/running Run uses it, no live Session's working directory is that path (a subagent Session does not count — updated 2026-12-22, ADR 0012), `git status --porcelain` is empty, no other open ticket depends on the branch, and `git worktree remove` (never `--force`) succeeds. Everything else is retained with a reason: dirty, live Session, still-open PR/release.

## Consequences

- External PRs are tracked and reviewed but can never be written to; only `superagent_comment` is allowed.
- The plugin never merges into a base branch; an observed merge/close event is the only trigger for reclamation, except a sub PR the plugin itself merged into its Epic integration branch (ADR 0036).
- Review runs are pinned to a commit; force-pushes before completion make the review `unverified`.
- Stage 3 can add GitLab/Gitea adapters behind the same ForgePort without touching the core model.
