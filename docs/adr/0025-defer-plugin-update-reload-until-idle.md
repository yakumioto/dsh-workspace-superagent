# ADR 0025 — Defer a plugin update's reload until the idle window

Date: 2026-12-25 · Status: accepted · Stage: Plugin update without interrupting active work (issue #150)

Amended in part by ADR 0039: a configuration save that changes only volatile fields takes
effect in place and does not reload; the planned-stop path below applies to binding-field
changes.
Amended in part by ADR 0043: no configuration save reaches this path at all — every save applies
in place, so the planned-stop path below is only the plugin-update path.

## Context

Updating the plugin from the configuration page installs the new version and
then reloads the plugin through DSH's HMR reconciliation. HMR stops the old
plugin entry, whose disposer calls `service.stop()`: every active Session turn
is cancelled and every in-flight Run is marked `interruptedBy: shutdown`. The
next start resumes a planned-stop Run as a new Run after verifying its side
effects, but the current turn is still cancelled and a Run without a PR starts
a fresh Session. A configuration save that changes a binding field follows the same HMR path (a volatile-only save takes effect in place, see ADR 0039).

The issue asked not to cancel active Sessions and Runs on update. It offered
deferred reload (install now, reload when idle) and an explicit confirmation
dialog. Reloading without cancelling was rejected: after unload the plugin's
tools, callbacks and adapters are gone, so a turn half-way through would lose
them.

## Decision

1. **Install, then defer the reload while work is active.** `lib/update.js`
   asks the service `isBusy()` after a successful install. When a Run is
   executing or a Session turn is in flight, the reload is not called: the
   updater records a pending reload (`status().pendingReload`, shown on the
   page) and waits for the service's idle window (`waitForIdle()`), then
   reloads once. With nothing active it reloads immediately as before.
2. **Busy means an executing Run or live Session turn.** `isBusy()` is
   `inFlight.size > 0 || sessions.size > 0`; a queued Run alone is not busy
   (it has not started and waits for the reload). The service resolves
   `waitForIdle()` waiters when a Run finishes or a Session is disposed / its
   conversation queue drains.
3. **A configuration save that reloads keeps the planned-stop path.** Its HMR reload is not
   gated by the idle window; the existing planned-stop resume behaviour is
   unchanged. The guide states this difference.
4. **A pending reload is not persisted.** It lives in the updater instance;
   if the plugin stops before the idle window the installed version is simply
   loaded on the next DSH start.

## Consequences

- An update during active work no longer cancels the running turn or
  interrupts a Worker; the page shows that the new version is installed and
  waiting for the current work to end.
- The new version is not active until the active Runs / turns finish; the
  operator cannot force an immediate reload from the page.
- The 0.30.2 `interruptedBy: shutdown` recovery path is untouched: a Run that
  is still interrupted (for example by a configuration-save reload) recovers
  as before.
