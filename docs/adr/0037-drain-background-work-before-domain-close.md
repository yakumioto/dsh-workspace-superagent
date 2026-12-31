# ADR 0037 — Stop in order: drain the background rounds before the storage domain closes

Date: 2026-12-30 · Status: accepted · Stage: Plugin reload must not crash the host (issue #217)

Amends: ADR 0025 (a configuration save still takes the HMR path; what changes is
what that path guarantees to the process)
Amended in part by ADR 0039: a save that changes only volatile runtime fields
takes effect in place and does not reload the plugin; the reload path below
applies to a binding-field change.
Amended in part by ADR 0043: the domain closed last is now the plugin's own
SQLite record store, and a configuration save no longer reaches this path at all
(it applies in place, so `stop()` is only the plugin stop). The stop order this
ADR fixed is unchanged.

## Context

Saving a binding field on the configuration page reloads the plugin through DSH's HMR
recomposition (a runtime-only save takes effect in place, see ADR 0039). The host stops the old plugin entry, its disposer awaits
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
   readiness.stop()])`, then lets the remaining background rounds finish, and
   only after that closes the storage domain. The work this ADR governs — the
   poller's rounds, the readiness watcher's passes and every timer round started
   through `runInBackground` — is finished before the close, so it cannot write
   to a domain that is already gone.

2. **Each owner drains what it started.** `createEventPoller` keeps a `running`
   map per workspace and `createReadinessWatcher` keeps its single `inFlight`
   promise; each gains `stop()`, which sets its own `stopping` flag and awaits
   that work through `Promise.allSettled` / `.catch`. `service.stop()` does the
   same for everything else it detached: `runInBackground` registers its promise
   in a `backgroundTasks` set, and `stop()` awaits that set before closing. That
   covers the outbox retry, the inbound replay, the release tick, the epic tick
   and an inbound IM message still being answered — each of them writes business
   state after an await on a platform. An inbound message that arrives after
   `stopping` is set is the one task still admitted: the platform has already
   acknowledged it to the sender and will not redeliver it, so it is stored as
   pending for the next start (its dispatch returns early) instead of being
   dropped like a timer tick.

3. **The drain is bounded, and the bound is a parameter.** `DRAIN_TIMEOUT_MS =
   5000`, overridable per instance (`drainTimeoutMs`), races the in-flight work.
   A stuck platform request therefore delays a reload by at most the bound
   instead of hanging it. The trade-off is explicit: past the bound a request may
   still be in flight when the domain closes, and that case is *tolerated* —
   see 4 and 5 — rather than prevented.

4. **While stopping, a round abandons instead of guessing.** In the poller,
   every store read and write in a round goes through one helper — reads return
   a private `STORE_GONE` sentinel, writes return `false`, when the poller is
   stopping or the domain reports `code === 'closed'`. A round that cannot read
   its state returns immediately — it never polls the platform with empty
   `previous`/`tracked` inputs (which would derive spurious events or replay a
   baseline), never advances the cursor, and leaves no backoff, so the next start
   re-polls from the persisted cursor. Checks sit before the round, after the
   platform request, and around each event ingest. The one poller write that
   bypasses the helpers is the backoff recorder in `pollWorkspaceSafely`'s catch:
   it is already the error handler, it writes nothing at all while `stopping`,
   and its own failure is caught and logged. The readiness pass has no such
   helpers; it checks `stopping` before each binding, before each PR and after
   each platform read, and its `poll()` never rejects: whatever a resumed pass
   still throws against a closed domain is logged `while stopping` instead of
   escaping. `retryOutbox` and `replayPendingInbound` take the cheaper form of
   the same rule: they return at the top of their loop while `stopping`, so a
   tick that starts during a reload writes nothing and leaves its items pending
   for the next process.

5. **A background failure is logged, never thrown.** Every timer callback
   started by `start()` and every detached dispatch goes through
   `runInBackground(label, task)`, which logs `"<label> failed: <message>"` and
   tracks the task for the drain; the poller's and readiness watcher's own
   `poll()` never reject, and a failure in the backoff-recording path swallows
   its second error too. The reclaim and auto-archive ticks keep their own
   `.catch` handlers (they predate this ADR and were never fatal) and are not
   part of the tracked set. This is deliberate: an unhandled rejection is fatal
   in this host, so "the log is the only report" is the correct contract for
   work no caller awaits. A failure that matters is still visible where it
   already was — the ticket state, the outbox, the panel — and the poller and
   readiness pass annotate their own failures with `while stopping` when they
   happened during a reload, so a genuine failure is not mistaken for one.

6. **The reload keeps its planned-stop semantics.** Draining does not make a
   reload gentler for active work: sessions are cancelled and in-flight Runs are
   marked `interruptedBy: shutdown` exactly as ADR 0025 describes. Only the
   process's survival changes.

## Consequences

- Saving a configuration no longer exits `dsh-web`. `npm test` covers the ways
  the old code failed: an in-flight round rejected during stop (poller and
  readiness), a failed round whose domain is already closed, a round that starts
  after the domain closed, and an IM message still being answered — each
  asserting no rejection escapes to `process.on('unhandledRejection')` and no
  store access happens after the close.
- The 5 s bound means a broken platform can still outlive the drain. What it
  cannot do is continue as if nothing happened: `stopping` is set before the
  drain, so the poller and readiness rounds abandon at their next guard, and the
  outbox, replay and release ticks stop before their next item. A round that
  straddles the bound — one platform request still open when the bound expires —
  may still attempt its own follow-up write and fail against the closed domain;
  that failure is logged by `runInBackground`, and the work it left undone stays
  where the store had it (a pending receipt, an open release task, an unadvanced
  cursor), so the next process repeats it rather than losing it.
  A reply that was already delivered but whose receipt could not be recorded is
  therefore sent again on the next start; a duplicate is preferred to a message
  the user never gets an answer to.
- A round that fails while stopping no longer records backoff, by design: a
  reload is not the platform's fault, and writing a 15-minute `skipUntil` because
  the domain closed mid-flight would stall the workspace after every save.
- The reclaim and auto-archive ticks are not drained. A tick already running
  when the domain closes still fails against it, but its own `.catch` (or
  `sessionArchive`'s own tick catch) logs the failure instead of letting it
  reach the host; what it left unfinished is retried on the next tick.
- `runInBackground` swallows errors that previously (accidentally) killed the
  process. A real defect in a timer callback is now a log line instead of a
  crash, which is quieter — so the label matters, and `lib/index.js` still logs
  plugin start failures where an operator will see them.
- The plugin never asks for a process restart. A reload is in-process by
  contract; a whole-process restart happens only when the host itself reports
  `restart-required`, and that is the host's call.
- Detaching a task is no longer enough to escape the drain: `runInBackground`
  keeps the promise, so a round it starts is waited for. The one case left out
  deliberately is a Session turn — it is cancelled and waited for by the session
  lifecycle of decision 6, not by this drain.
