# ADR 0030 — Borrow an idle host Agent and defer a held Session for Worker Runs

Date: 2026-12-28 · Status: accepted

Amends ADR 0022 (development Session reuse) by extending the host-owned idle
Agent borrowing of ADR 0023 (IM conversations) to Worker Runs. Related: issue
#179.

## Context

A follow-up work Run resumes the development Session of an open internal PR
(ADR 0022). DSH keeps a Session opened in the GUI live as an idle Agent, and a
running Agent or another process holds the Session's write handle. Before this
change only the IM path borrowed an idle host Agent (ADR 0023); a Worker Run
always called `agents.resume`, which fails with `SessionAlreadyOwnedError`
when someone holds the Session. The Run was then marked failed and, because a
live owner exists, was not replaced, so a comment event ended without any work
and consumed the retry budget.

## Decision

1. **Borrow an idle host Agent.** When a Worker Run reuses a Session the host
   keeps live and idle, the Run delivers its turn into that Agent
   (`adoptedAgent` → `host.adopt`) instead of opening a second writer, exactly
   as the IM path does. The Agent is not disposed and its working directory and
   permission state are left as the host has it.
2. **Defer, don't fail, a held Session.** When the Session is held by a
   running host Agent (`phase: 'busy'`) or another write handle
   (`SessionAlreadyOwnedError`), the Run returns to `queued` with a retry time
   that doubles from 15 seconds up to 5 minutes. It does not call `finishRun`,
   so it does not consume the retry budget or change the Ticket's state. The
   service's retry tick pumps workspaces with a deferred Run, and a deferred
   Run starts at once when the host keeps its Session idle again.
3. **Keep "never retry a delivered prompt or race another owner".** Delivery
   errors and failed resumes with no other owner keep their old behaviour: the
   Run fails and is not retried. Only a Session that is demonstrably held by
   someone else is deferred.

## Consequences

- A comment on an Issue whose Session is open in the GUI reaches the Worker,
  and a Session held briefly (a running turn, another process releasing it)
  is retried automatically.
- A Session held by another process without end stays deferred until that
  owner releases it; the Run stays `queued` with the holder's error, and the
  Ticket is not marked `needs_human` by this condition.
- The deferral is per Run and is not a new Session type or a configuration.
  The retry tick is shared with the outbox and inbound retries.
