# ADR 0024 — Steered Issue updates are delivered with the `user` source kind

Date: 2026-12-25 · Status: accepted · Stage: Issue update steering visibility (issue #148)

## Context

An Issue change that arrives while its Run is active is steered into the Run's
live Session as a message (`agent.steer`, consumed at the next step boundary).
Until now every plugin-delivered message used the plugin's own source kind
(`superagent`). The DSH GUI renders a `user/message` as a visible user/steering
bubble only when `source.kind === 'user'`; any other kind is classified as a
context injection and folded into the step's process group. The steered Issue
update therefore reached the Worker (and was acted on) but was invisible as an
input in the Session's GUI. The issue asked for the update to be visibly a
steering/user message, and offered using `source.kind = 'user'` as the
implementation direction.

## Decision

1. **A steered Issue update carries `source.kind = 'user'`.**
   `ISSUE_UPDATE_SOURCE_KIND` in `lib/core/session-host.js` names the value; the
   Run id, Ticket id and event kind stay as extra source fields. All other
   plugin-delivered prompts keep `SESSION_SOURCE_KIND` (`superagent`): they are
   turn prompts, not steering.
2. **Only steering uses `user`.** The distinction "human typed this" versus
   "plugin injected context" is intentionally given up for this one message so
   the GUI shows it where a user looks for pushed input. The plugin never reads
   `source.kind === 'user'` to decide about steering (the inbound key and the
   ticket/run identity are read from their own fields), so nothing in the plugin
   mistakes it for a human prompt.

## Consequences

- The DSH GUI shows the steered Issue update as a steering bubble instead of a
  folded context injection.
- DSH consumers that treat `source.kind === 'user'` as human input see this
  message too: continuation eligibility (no `rpcId`, so it is never taken for a
  browser-submitted prompt), and the goal tools' `directHuman` authority (a
  Worker in that turn may call `create_goal`/`update_goal`, which a plugin-only
  source would not authorize). The plugin titles its Sessions itself, so
  automatic title regeneration does not apply.
