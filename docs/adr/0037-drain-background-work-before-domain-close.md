# ADR 0037 — Stop in order: drain the background rounds before the storage domain closes

Date: 2026-12-30 · Status: accepted · Stage: Plugin reload must not crash the host (issue #217)

Amends: ADR 0025 (a configuration save still takes the HMR path; what changes is
what that path guarantees to the process)

## Context

Saving any field on the configuration page reloads the plugin through DSH's HMR
recomposition. The host stops the old plugin entry, its disposer awaits
`service.stop()`, and only then does the service close the storage domain. The
old `stop()` cleared the five timers and closed the domain, but the background
work those timers had started was fire-and-forget: `void poller.poll()`,
`void readiness.poll()`, `void retryOutbox()` and `void tickEpics()` had no
handler at all.

So a round already in flight kept running against a domain that was closed
underneath it. `repo.poll_state.get(workspaceId)` threw `DomainError: domain
'workspace_superagent' is closed` from the round's own failure path, the
rejection escaped `Promise.all(pending)`, and because nothing handled it the host
turned it into a fatal process exit. In production this crashed the whole
`dsh-web` process on a mere configuration save — twice on 2026-12-30 — which is
the opposite of what an in-process reload is for.

Two things are easy to get wrong here and both are tempting:

- **Catching everything at the top and calling it done.** A `try/catch` around
  `poll()` alone hides the crash but leaves the real defect: state written after
  the domain closed, a cursor advanced by a round that could not read its own
  inputs, or a background write that fails silently.
- **Awaiting the in-flight work with no bound.** Correct-looking, but a platform
  request that never returns would hang the reload forever, and the host's reload
  path is not abortable.

The host also cannot help: `restart-required` exists, but it is the host's own
verdict about the profile, not something a plugin may reach for by failing hard.

## Decision

1. **Stop is an order, not a set of independent cleanups.** `service.stop()` sets
   `stopping`, clears every timer, then `await Promise.allSettled([poller.stop(),
   readiness.stop()])`, and only after that closes the storage domain. Nothing
   may read or write business state between the drain and the close.

2. **Both loops own their in-flight work.** `createEventPoller` keeps a `running`
   map per workspace and `createReadinessWatcher` keeps its single `inFlight`
   promise; each gains `stop()`, which sets its own `stopping` flag and awaits
   that work through `Promise.allSettled` / `.catch`.

3. **The drain is bounded, and the bound is a parameter.** `DRAIN_TIMEOUT_MS =
   5000`, overridable per instance (`drainTimeoutMs`), races the in-flight work.
   A stuck platform request therefore delays a reload by at most the bound
   instead of hanging it. The trade-off is explicit: past the bound a request may
   still be in flight when the domain closes, and that case is *tolerated* —
   see 4 and 5 — rather than prevented.

4. **While stopping, a round abandons instead of guessing.** Every store read in
   a round goes through one helper that returns a private `STORE_GONE` sentinel
   when the poller is stopping or the domain reports `code === 'closed'`; every
   write goes through a helper that returns `false` in the same cases. A round
   that cannot read its state returns immediately — it never polls the platform
   with empty `previous`/`tracked` inputs (which would derive spurious events or
   replay a baseline), never advances the cursor, and leaves no backoff, so the
   next start re-polls from the persisted cursor. Checks sit at the three places
   a long await can straddle a stop: before the round, after the platform
   request, and around each event ingest.

5. **A background failure is logged, never thrown.** Every timer callback and
   every detached dispatch goes through `runInBackground(label, task)`, which
   logs `"<label> failed: <message>"`; the poller's and readiness watcher's own
   `poll()` never reject, and a failure in the backoff-recording path swallows
   its second error too. This is deliberate: an unhandled rejection is fatal in
   this host, so "the log is the only report" is the correct contract for work
   no caller awaits. A failure that matters is still visible where it already
   was — the ticket state, the outbox, the panel — and every logged line carries
   `while stopping` when it happened during a reload, so a genuine failure is not
   mistaken for one.

6. **The reload keeps its planned-stop semantics.** Draining does not make a
   reload gentler for active work: sessions are cancelled and in-flight Runs are
   marked `interruptedBy: shutdown` exactly as ADR 0025 describes. Only the
   process's survival changes.

## Consequences

- Saving a configuration no longer exits `dsh-web`. `npm test` covers the three
  ways the old code failed: an in-flight round rejected during stop (poller and
  readiness), a failed round whose domain is already closed, and a round that
  starts after the domain closed — each asserting no rejection escapes to
  `process.on('unhandledRejection')` and no store access happens after the close.
- The 5 s bound means a broken platform can still outlive the drain. What it
  cannot do is write: `stopping` is set before the drain, so a round that returns
  late finds every read and write inert. A round abandoned this way loses its
  batch — the next start polls from the persisted cursor and re-derives it.
- A round that fails while stopping no longer records backoff, by design: a
  reload is not the platform's fault, and writing a 15-minute `skipUntil` because
  the domain closed mid-flight would stall the workspace after every save.
- `runInBackground` swallows errors that previously (accidentally) killed the
  process. A real defect in a timer callback is now a log line instead of a
  crash, which is quieter — so the label matters, and `lib/index.js` still logs
  plugin start failures where an operator will see them.
- The plugin never asks for a process restart. A reload is in-process by
  contract; a whole-process restart happens only when the host itself reports
  `restart-required`, and that is the host's call.
