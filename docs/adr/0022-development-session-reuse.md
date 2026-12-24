# ADR 0022 — Resume the development Session while an internal PR is open

Date: 2026-12-23 · Status: accepted

Amends ADR 0016 and ADR 0020.

## Context

Conflict repairs, CI fixes and review changes shared the Issue branch and worktree
but lost the author's reasoning on every Run. Keeping an Agent loaded throughout
review would tie up resources and prevent safe worktree reclamation.

## Decision

An open internal PR identifies the development Session through its originating
work Run. The Issue can follow that PR through an implemented-by link on the
same branch. A reference alone grants no access to that history. The workspace,
repository, branch and worktree must match. A continuation records the origin
Run in `continuationOf` so an independent repair from before the upgrade cannot
displace the original Session.

Resume the persisted Session, remount tools and bind it to the current Run.
Release the Agent after the turn. Keep the current Session out of automatic
archiving until the PR closes or merges. Respect manual archiving.

## Consequences

Each Run still owns its report, timeout, branch lock and delivery. A missing
Session can be replaced before prompt delivery if no live owner exists. A
completed replacement becomes the next resume target. Delivery errors never
trigger a second prompt. IM conversations keep one Session per conversation
(ADR 0023); external reviews and release Runs retain their separate histories.
