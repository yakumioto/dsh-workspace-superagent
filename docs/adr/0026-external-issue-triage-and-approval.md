# ADR 0026 — Triage and approve external Issues before work

Date: 2026-12-26 · Status: accepted

Amended: 2026-12-26 (issue #160 — Gitee issues: the repository owner or a
collaborator with admin/write/push permission is trusted; ADR 0029)

Amends ADR 0022 (a work Run resumes the originating work Run's Session);
see also ADR 0016 on the temporary Session lifecycle.

## Context

With `triggerLabels` and `allowedIdentities` empty (the default configuration),
anyone who can open an Issue starts a work Run: branch, worktree, a full
development Session and LLM calls. A malicious or low-quality Issue therefore
costs real resources without anyone having judged it. Requirements created from
an authorized IM conversation and Issues created by the plugin itself are
trusted; an Issue opened by someone outside the repository is not.

## Decision

Classify an Issue by its creator, not by later actors. The creator is trusted
when it is the repository owner or a maintainer (GitHub `author_association`
`OWNER` / `MEMBER` / `COLLABORATOR`; GitLab project membership with Developer
access or above; Gitea repository owner or a collaborator with write
permission — an unknown or failed lookup is external), when the Issue came from
an authorized IM conversation or the plugin/an agent, or when the Ticket was
already developed. Any other external Issue starts no work Run.

An external Issue's first trigger creates one read-only `triage` Run: no
branch, no development worktree, only a detached base-branch snapshot. Its
report is turned into one Issue comment (CallIntent `superagent_triage_comment`,
echo-suppressed) and the Ticket's triage conclusion, and the Ticket waits in
`awaiting_approval`. A triage failure is not a work failure and does not
consume work retries; a triage Run without a conclusion parks the Ticket in
`needs_human`, whose requeue runs another triage.

The operator decides in the control panel: approving starts the ordinary work
Run on `agent/issue-<N>` (creating the branch and worktree only then), rejecting
moves the Ticket to `rejected`. No comment is an approval: comments, edits and
labels during `awaiting_approval` do nothing, and a comment or reopen on a
`rejected` (or `awaiting_approval`) Issue only runs another read-only triage.

Triage and development share one Session per Issue: the approved work Run
resumes the triage Session (same `sessionId`), moves its cwd to the new
worktree and states in the prompt that the triage phase is over. The read-only
nature of triage remains a prompt convention, not a tool restriction.

`approveExternalIssues` defaults to `true`, so the default behaviour changes on
upgrade; `maxAwaitingApproval` (default 20, 0 = unlimited) caps the number of
Issues awaiting approval and therefore the number of triage Runs a workspace
can start. `allowedIdentities` and `triggerLabels` keep their existing meaning
as admission gates that apply before this decision.

## Consequences

Opening an Issue no longer guarantees a work Run: external Issues wait for a
maintainer, and the defaults change after upgrade (documented in the guide).
Each external Issue costs at most one triage Run until a human acts, and the
awaiting-approval cap bounds that cost. A triage Run cannot be technically
prevented from writing while it holds the detached snapshot — the snapshot is
not the user's checkout, and the prompt forbids git writes. The Session is
reused across the read-only-to-development transition, so the new prompt and
cwd change must be explicit. Platform adapters now make an extra membership
lookup per distinct Issue author (cached); a failed lookup errs toward external.
