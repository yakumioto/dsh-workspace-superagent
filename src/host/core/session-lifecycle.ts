// @ts-nocheck
// The shared lifecycle of every plugin-owned temporary Session: create or resume the
// owned Session, register it, deliver one prompt, wait for `turn/end` (a
// timeout cancels the turn), then drain and dispose it. There is one Session
// concept: what a Session is asked to do selects its prompt and hook, and the
// same timeout applies to every Session; every temporary Session joins its
// Workspace after its first turn.
import { redact } from '../util/redact.ts'
import { CANCEL_CAUSE } from './cancel-cause.ts'

export const DEFAULT_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000
// After a timeout cancel, wait this long for the host's real turn/end before
// releasing the session (the Worker path also awaits turn/end).
export const SESSION_CANCEL_GRACE_MS = 30 * 1000

export function createSessionLauncher({
  ctx, host, sessions, log = () => {}, cancelGraceMs = SESSION_CANCEL_GRACE_MS, archive = null, agentTools = null,
}) {
  const grantTools = (agent) => {
    try { agentTools?.grant?.(agent) } catch (error) {
      log(`session ${agent?.id ?? ''}: grant plugin tools failed: ${redact(String(error?.message ?? error))}`)
    }
  }
  const revokeTools = (agent) => {
    try { agentTools?.revoke?.(agent) } catch (error) {
      log(`session ${agent?.id ?? ''}: revoke plugin tools failed: ${redact(String(error?.message ?? error))}`)
    }
  }
  const archiveCall = async (sessionId, method, args) => {
    try {
      await archive?.[method]?.(...args)
    } catch (error) {
      log(`session ${sessionId}: archive ${method} failed: ${redact(String(error?.message ?? error))}`)
    }
  }

  async function disposeSession(handle, sessionId) {
    // The plugin tools belong to this turn only, including a borrowed host
    // Agent: the user's own Session must not keep them after the turn.
    revokeTools(handle?.agent)
    // A host-kept Agent is only borrowed for one turn: leave it and its
    // children as the host has them.
    if (handle.adopted !== true) {
      try {
        const subagents = ctx.get('subagents')
        if (typeof subagents?.drainDescendants === 'function') await subagents.drainDescendants([handle.agent])
      } catch (error) {
        log(`session ${sessionId}: drain subagent sessions failed: ${redact(String(error?.message ?? error))}`)
      }
    }
    try { await handle.dispose() } catch (error) {
      log(`session ${sessionId}: dispose failed: ${redact(String(error?.message ?? error))}`)
    }
  }

  /**
   * Start one temporary Session. `ready` resolves once the prompt was
   * delivered (or the start failed and the Session is gone); `done` resolves
   * after the turn ended (or timed out), the after-turn hook ran and the
   * Session was disposed. Neither promise rejects; failures are returned as
   * `{ ok: false, phase, error }` (optionally `aborted: true`).
   */
  function start({
    sessionId, resume = false, binding, inboundKey, run, workspacePath, preset, model, cwd, title, previousTitle,
    setup, prompt, source, timeoutMs, adoptedAgent,
    abortIf, prepare, onEvent, onError, afterTurn, beforeDispose,
  }) {
    let resolveReady
    let resolveDone
    const ready = new Promise(resolve => { resolveReady = resolve })
    const done = new Promise(resolve => { resolveDone = resolve })
    let settleReady = (value) => { resolveReady(value); settleReady = () => {} }
    let settleDone = (value) => { resolveDone(value); settleDone = () => {} }

    let handle = null
    let turnEnd = null
    let timedOut = false
    let turnTimer = null
    let cancelTimer = null
    let resolveTurn
    const turnDone = new Promise(resolve => { resolveTurn = resolve })
    const onTurnEnd = (event) => {
      if (!turnEnd) turnEnd = event
      resolveTurn(turnEnd)
    }
    const offEvent = ctx.on?.('session/event', (session, event) => {
      if (String(session?.id ?? '') !== String(sessionId)) return
      if (typeof onEvent === 'function') {
        try { onEvent(event) } catch (error) { log(`session ${sessionId}: event hook failed: ${redact(String(error?.message ?? error))}`) }
      }
      if (event?.type === 'turn/start' || event?.type === 'turn/end') {
        const at = Number(event?.time)
        if (Number.isFinite(at)) void archiveCall(sessionId, 'touch', [sessionId, at])
        else void archiveCall(sessionId, 'touch', [sessionId])
      }
      if (event?.type === 'turn/end') onTurnEnd(event)
    })
    const offDisposed = ctx.on?.('session/disposed', (session) => {
      if (String(session?.id ?? '') !== String(sessionId) || turnEnd) return
      onTurnEnd({ data: { reason: { kind: 'disposed' } } })
    })
    const offError = typeof onError === 'function' && typeof ctx.on === 'function'
      ? ctx.on('agent/error', (payload) => {
          if (String(payload?.agent?.id ?? '') !== String(sessionId)) return
          try { onError(payload) } catch (error) { log(`session ${sessionId}: error hook failed: ${redact(String(error?.message ?? error))}`) }
        })
      : null
    const cleanupListeners = () => {
      for (const off of [offEvent, offDisposed, offError]) { try { off?.() } catch {} }
    }
    const clearTimers = () => {
      if (turnTimer) { clearTimeout(turnTimer); turnTimer = null }
      if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null }
    }
    const releaseAndDispose = async ({ beforeDisposeHook = true } = {}) => {
      clearTimers()
      cleanupListeners()
      if (beforeDisposeHook && typeof beforeDispose === 'function') {
        try { await beforeDispose() } catch (error) {
          log(`session ${sessionId}: before-dispose hook failed: ${redact(String(error?.message ?? error))}`)
        }
      }
      await archiveCall(sessionId, 'touch', [sessionId])
      sessions.remove(sessionId)
      if (handle) await disposeSession(handle, sessionId)
    }
    const failure = (phase, error) => ({
      ok: false, phase, error: redact(String(error?.message ?? error)),
    })

    void (async () => {
      try {
        try {
          // A host-kept idle Agent already answers for this Session: deliver
          // into it instead of creating a second owner, and never dispose it.
          // Re-check at delivery time: the host may have released it since the
          // dispatch decision, and a running host Agent is busy, not gone.
          let adoptable = adoptedAgent
          if (adoptable) {
            const live = ctx.get?.('agents')?.get?.(sessionId)
            if (live !== adoptable) adoptable = undefined
            else if (live.status !== 'idle') {
              cleanupListeners()
              const outcome = { ok: false, phase: 'busy', error: 'host Agent is running' }
              settleReady(outcome)
              settleDone(outcome)
              return
            }
          }
          // Grant inside the Agent setup as well as after acquisition: setup
          // runs before the Agent is published, so the first model step of a
          // created or resumed Session already lists the plugin tools.
          const grantSetup = async (agentCtx, agent) => {
            grantTools(agent)
            if (typeof setup === 'function') {
              try { return await setup(agentCtx, agent) } catch (error) { revokeTools(agent); throw error }
            }
          }
          handle = adoptable
            ? await host.adopt(adoptable, { title, previousTitle })
            : await host.createOwnedSession({ sessionId, resume, workspacePath, preset, model, cwd, title, previousTitle, setup: grantSetup })
          // A borrowed host Agent is granted only now, at the moment of lending.
          if (handle.adopted === true) grantTools(handle.agent)
        } catch (error) {
          cleanupListeners()
          const outcome = failure('create', error)
          settleReady(outcome)
          settleDone(outcome)
          return
        }
        // A borrowed host Agent is the host's Session, not a plugin-managed one.
        if (handle.adopted !== true) await archiveCall(sessionId, 'record', [{ sessionId }])
        if (abortIf?.()) {
          cleanupListeners()
          sessions.remove(sessionId)
          await disposeSession(handle, sessionId)
          const outcome = { ok: false, phase: 'aborted', aborted: true }
          settleReady(outcome)
          settleDone(outcome)
          return
        }
        sessions.add(sessionId, {
          binding,
          ...(inboundKey ? { inboundKey } : {}),
          ...(run ? { run } : {}),
          agent: handle.agent, done,
        })
        try {
          // A borrowed host Agent already belongs to its Workspace.
          if (handle.adopted !== true) await host.ensureMember(binding.workspaceId, handle.agent)
        } catch (error) {
          await releaseAndDispose({ beforeDisposeHook: false })
          const outcome = failure('attach', error)
          settleReady(outcome)
          settleDone(outcome)
          return
        }
        try {
          if (typeof prepare === 'function') await prepare(handle, handle.agent)
        } catch (error) {
          await releaseAndDispose()
          const outcome = failure('prepare', error)
          settleReady(outcome)
          settleDone(outcome)
          return
        }
        const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_SESSION_TIMEOUT_MS
        turnTimer = setTimeout(() => {
          timedOut = true
          try { handle.agent.cancel(CANCEL_CAUSE.timeout()) } catch {}
          cancelTimer = setTimeout(() => {
            if (!turnEnd) onTurnEnd({ data: { reason: { kind: 'aborted', reason: CANCEL_CAUSE.timeout() } } })
          }, cancelGraceMs)
          cancelTimer.unref?.()
        }, timeout)
        turnTimer.unref?.()
        try {
          host.deliver(handle.agent, prompt, source)
        } catch (error) {
          await releaseAndDispose()
          const outcome = failure('deliver', error)
          settleReady(outcome)
          settleDone(outcome)
          return
        }
        settleReady({ ok: true, titleApplied: handle.titleApplied === true })
        await turnDone
        clearTimers()
        if (typeof afterTurn === 'function') {
          try { await afterTurn({ turnEnd, timedOut }) } catch (error) {
            log(`session ${sessionId}: after-turn hook failed: ${redact(String(error?.message ?? error))}`)
          }
        }
        await releaseAndDispose()
        settleDone({ ok: true, turnEnd, timedOut })
      } catch (error) {
        const outcome = failure('internal', error)
        try { await releaseAndDispose({ beforeDisposeHook: handle !== null }) } catch {}
        settleReady(outcome)
        settleDone(outcome)
      } finally {
        cleanupListeners()
        clearTimers()
      }
    })()

    return { sessionId, ready, done }
  }

  return { start }
}
