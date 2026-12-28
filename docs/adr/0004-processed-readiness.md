# ADR 0004 — "Processed" readiness marker and auto-trigger on Issue creation

> **Amended (2026-12-28, issue #183):** each development round notifies once — the comment
> CallIntent and IM reply are scoped by the round (latest work Run), an `issue_edited` on a
> `processed` Issue revives it, and the `已处理` label is still added once.

Date: 2026-12-19 · Status: accepted · Stage: 4 (Issue → PR → processed loop)

## Context

The requested flow is: a user asks for a feature (often through IM) → the plugin creates an
Issue → a Worker develops it and opens a PR → once the PR is ready to merge, the Issue is marked
`已处理`, commented, and the requesting IM conversation is told. "Ready" is defined by the user as
**CI passed and no merge conflict**. The plugin must never close the Issue itself: the close
semantics belong in the PR body so the platform closes it on merge.

This forced two decisions that are costly to reverse and surprising without context: the default
`triggerLabels` value, and adding a Ticket state outside the original five.

## Decisions

1. **Readiness is a pure rule on normalized facts.** Each ForgePort's `viewPr` reports
   `hasConflicts` (true/false/null), `draft`, and `ciState` (`pass|fail|pending|none|unknown`).
   `isReadyForMerge` (lib/core/readiness.js) admits only open, non-draft, conflict-free PRs whose
   CI is `pass` or `none`. `unknown` never counts as ready; `none` (a project with no CI) does.
2. **Readiness is polled, not evented.** GitHub computes `mergeable` asynchronously, Gitea has no
   CI status, and no platform emits a "now mergeable" event. The service polls internal PRs every
   `readinessPollMs` (default 60 s) and also on any PR event and after each Run; the poll is
   serialized per process.
3. **The plugin writes a closing keyword, never a close.** `superagent_create_pr` appends
   `Closes #<issue>` to the PR body (`withClosingReference`) unless an equivalent closing
   reference for this repository is already there. Closing stays a human merge action.
4. **Marking a processed Issue is idempotent and safe to interrupt.** The Ticket is moved to
   `processed` before any external write so the bot's own label/comment webhooks cannot start a
   Run. Each write is guarded by a CallIntent (`processed:comment:<ticket>:<round>` and
   `processed:label:<ticket>:已处理`); a missing receipt is retried next poll, but a comment
   whose outcome is `unknown` stops and leaves the Issue for a human rather than risking a
   duplicate. `processed.complete` records that all writes finished. The comment and the IM
   reply are scoped by the round (the latest work Run on the Issue) so a revived Issue that
   finishes new work notifies again in a later round, while the label is inserted once
   (`processed.round` records the round that was notified; a marker written before rounds
   existed has no `round` and counts as notified for the current round, so an upgrade never
   re-notifies an already-processed Issue).
5. **IM origin is derived from the creation CallIntent.** When an IM-triggered Session answers an IM
   message, `superagent_create_issue` reads the latest inbound message key from its session log
   and stores it on the CallIntent; the Issue Ticket's `source` becomes `{ kind: 'im', inboundKey }`.
   Only such an Issue gets an IM reply when processed; a developer-created Issue (`external`) gets
   the Issue comment and label only.
6. **`triggerLabels` defaults to `[]` (no gate).** The requested flow needs Issue creation alone
   to start a Worker; an empty list means no label requirement. To keep that safe, the Issue
   branch of admission now suppresses the bot's own comment echoes by CallIntent comment id
   (previously only the PR branch did). The bot actor itself is not blanket-blocked on Issues,
   because on GitHub the bot may be the maintainer's own account and a human comment on an Issue
   is a legitimate trigger. A `processed` (or `waiting_external`) Issue admits a new Run from a
   human comment or an edit (`issue_edited`) of the still-open Issue while it remains open;
   labels and other events still do not revive it. Admission clears the wait and processed
   markers so readiness can mark it again once the new work is ready.

## Consequences

- A workspace relying on the old default must set `triggerLabels: ['ready-for-agent']` again to
  keep label-gated admission. Existing bindings keep their stored policy.
- A `processed` Issue reopened on the platform returns to `pending`, and a still-open `processed`
  Issue given a new comment or edited starts work again; both can be processed again after the PR
  is updated, and the new round posts a new comment and replies to the requesting IM conversation
  again (the label is not re-added).
- The marker needs platform write access to labels. GitHub needs `gh label create`/`--force` for
  a missing label; Gitea needs a label-create retry; GitLab creates missing labels implicitly.
  Research and platform limits: docs/research/processed-readiness.md.
- Readiness ignores required approvals and branch protection: the plugin only checks CI and
  conflicts, which is the user's definition.
