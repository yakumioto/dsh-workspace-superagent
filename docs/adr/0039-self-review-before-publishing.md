# ADR 0039 — Self-review comes before publishing

Date: 2026-12-30 · Status: accepted · Stage: Worker self-review (issue #223)

Amends: ADR 0006 (behaviour belongs in configurable prompt text, not hard tool
blocks; this adds a small append-only rule layer no prompt config removes, and
one refusal at the report tool)

See ADR 0006 on the full-access Worker and its CLI PR path, and ADR 0036 on the
Epic turn that delegates its sub PRs to the same Worker.

## Context

A Worker is told to open a pull request before reporting success, and the plugin
verifies the PR at Run end. Nothing in the prompt or the plugin told the Worker
*when* its own review had to happen. In practice a Work Run pushed its branch and
opened the pull request first, then delegated a review to a subagent, read the
findings and — because the pull request already existed and CI was green — the
Run reported success before the review had finished. A human saw a MERGEABLE PR
and merged it, and the review subagent's findings arrived after the merge.

The plugin cannot see the remote in real time and deliberately does not gate
`git push` or `gh pr create`: the accepted QA practices are branch attribution at
Run end and prompt rules (ADR 0006), and the Worker may use the platform CLI.
What the plugin *can* see is its own Session tree: the host's subagent service
lists a Session's descendants and its Agent registry knows which of them are
inside a turn. That is the one part of "is the review finished?" that is a fact
rather than a promise.

## Decision

1. **The default worker prompt states the order as a numbered sequence.** Make
   the change, self-review it (read your own diff, or start a subagent for the
   review and wait for its conclusion), fix or consciously dismiss every
   finding, then commit and push, then open the pull request, then report. A
   pull request must never appear on the remote while the review of that round
   is still running.

2. **The ordering rule is appended, not configurable.** `prompts.worker`
   replaces the instructions above it; the plugin appends its own rules under a
   "Rules the plugin always appends" heading. That is the one append layer
   (`appendedRulesFor` / `APPENDED_RULES` in `lib/core/worker-prompt.js`): it
   carries the unattended-Run rules of ADR 0038 for every Run prompt key, and
   the worker key adds the self-review rule here; nothing else appends a second
   section. Both are guarantees of the plugin, so no prompt configuration can
   remove either. The configuration page shows the editable prompt only, not the
   appended rules; the guide states that they are always present.

3. **A `succeeded` report is refused while a subagent the Run started is still
   working.** `superagent_report` looks up the Session's descendant entries
   (`subagents.listDescendants`) and intersects their ids with the running
   Agents (`agents.list()` with `status === 'running'`). If any is running, the
   report is rejected with a readable error naming them; the Worker waits
   (`wait_agent`), reads the conclusion, fixes what it found and reports again.
   A child parked between turns does not block. When the host cannot list
   descendants the check is skipped rather than failing every report, so the
   rule degrades to prompt-level only.

4. **A refused report never becomes the Run result.** The refusal reason is
   kept in the runner's memory for the life of the Run, so a Run that ends
   without another report is recorded `unverified` with that reason (not a
   generic "no report tool call") and its Ticket follows the normal unverified /
   retry path. Non-success reports
   (`failed`, `waiting`, `needs_human`) are accepted while a subagent runs: they
   do not claim the round is finished.

5. **The plugin still does not block pushes or PR creation.** A brand-new PR
   whose review subagent is still running remains the human's to catch; the
   enforcement point is the report tool, where the Worker itself claims the
   round is done.

## Consequences

- A Work Run that delegates its self-review to a subagent and reports early is
  recorded `unverified` and retried, instead of leaving a mergeable PR a human
  can merge before the review lands.
- An operator who rewrites `prompts.worker` keeps their own instructions but
  cannot delete the ordering rule.
- The check depends on two host services (`subagents`, `agents`). If either is
  absent or unreadable the check degrades to prompt-only rather than blocking
  every report; tests cover both paths.
- Reviewers and Epic turns go through the same report tool, so the same
  protection applies to them: a review Run also must not report success while
  its review subagent is still working.
