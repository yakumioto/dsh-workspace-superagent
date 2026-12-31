// The shared lifecycle of every plugin-owned temporary Session: create or resume the
// owned Session, register it, deliver one prompt, wait for `turn/end` (a
// timeout cancels the turn), then drain and dispose it. There is one Session
// concept: what a Session is asked to do selects its prompt and hook, and the
// same timeout applies to every Session; every temporary Session joins its
// Workspace after its first turn.
import { redact } from '../util/redact.ts'
import { CANCEL_CAUSE } from './cancel-cause.ts'
import type { SessionArchive } from './session-archive.ts'
import type { SessionHandle, SessionHost } from './session-host.ts'
import { errorText, hostService } from './session-host.ts'
import type {
  AgentErrorPayload, AgentHandle, AgentRegistryPort, CancelCause, CreateSessionOptions, HostContext,
  SessionEvent, SessionRegistryPort, SubagentService,
} from './ports.ts'

export const DEFAULT_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000
// After a timeout cancel, wait this long for the host's real turn/end before
// releasing the session (the Worker path also awaits turn/end).
export const SESSION_CANCEL_GRACE_MS = 30 * 1000

/** The phase a start failed in (or the start blocked on); absent on success. */
export type SessionPhase = 'create' | 'attach' | 'prepare' | 'deliver' | 'busy' | 'aborted' | 'internal'

/** The `turn/end` event shape this module reads: its reason names how the turn ended. */
export interface TurnEndReason {
  kind?: string
  error?: unknown
  reason?: unknown
  [field: string]: unknown
}

/** A turn-end event this module can read a reason from. */
export interface TurnEndEvent {
  type?: string
  time?: number
  data?: { reason?: TurnEndReason, [field: string]: unknown }
}

/**
 * What `ready` and `done` resolve to. A start either succeeded (`ok: true`,
 * with `titleApplied` once delivered and `turnEnd`/`timedOut` once the turn
 * ended) or failed (`ok: false` with the `phase` and `error`, and `aborted`
 * when a shutdown stopped it before start).
 */
export interface SessionOutcome {
  ok: boolean
  phase?: SessionPhase
  error?: string
  aborted?: boolean
  titleApplied?: boolean
  turnEnd?: TurnEndEvent | null
  timedOut?: boolean
}

/** One running Session: its id, the promise the prompt was delivered and the completion outcome. */
export interface SessionLifecycle {
  sessionId: string
  ready: Promise<SessionOutcome>
  done: Promise<SessionOutcome>
}

/** The parts of the plugin tool registry the launcher grants and revokes. */
export interface AgentToolGrants {
  grant?(agent: unknown): void
  revoke?(agent: unknown): void
}

/**
 * The entry the launcher registers for a running Session. `ports.SessionEntry`
 * types `run` as the full stored `Run`, while the launcher only holds the
 * `{ runId }` handle the callers pass, so the entry is restated minimally here
 * alongside `binding`, `agent` and `done`, which the launcher also writes.
 */
export interface LauncherSessionEntry {
  binding?: SessionBindingRef
  inboundKey?: string
  run?: { runId: string }
  agent?: AgentHandle
  done?: Promise<SessionOutcome>
  [key: string]: unknown
}

/**
 * The Session registry as the launcher writes it: `ports.SessionRegistryPort`
 * plus the add/remove the registry (`session-registry.ts`) also offers.
 */
export interface LauncherSessionRegistry extends SessionRegistryPort {
  add(sessionId: string, entry: LauncherSessionEntry): LauncherSessionEntry
  remove(sessionId: string): boolean
}

/**
 * The subagent service as the launcher drains it: `ports.SubagentService`
 * plus the drain verb that stops a Session's still-running descendants.
 */
export interface SubagentDrainService extends SubagentService {
  drainDescendants?(agents: unknown[]): Promise<unknown> | void
}

/** Everything one `createSessionLauncher` call needs. */
export interface SessionLauncherOptions {
  ctx: HostContext
  host: SessionHost
  sessions: LauncherSessionRegistry
  log?: (message: string) => void
  cancelGraceMs?: number
  archive?: SessionArchive | null
  agentTools?: AgentToolGrants | null
}

/** Where one started Session belongs; its Workspace id is all the launcher reads. */
export interface SessionBindingRef {
  workspaceId: string
}

/** Everything one `start` call may carry; only the id and prompt are required. */
export interface StartSessionOptions {
  sessionId: string
  resume?: boolean
  binding: SessionBindingRef
  inboundKey?: string
  run?: { runId: string }
  workspacePath?: string
  preset?: string
  model?: CreateSessionOptions['agentOptions']
  cwd?: string
  title?: string
  previousTitle?: string | null
  setup?: (agentCtx: HostContext, agent: AgentHandle) => Promise<unknown> | unknown
  prompt: string
  source?: { kind?: string, fields?: Record<string, unknown> }
  timeoutMs?: number
  adoptedAgent?: AgentHandle
  abortIf?: () => boolean
  prepare?: (handle: SessionHandle, agent: AgentHandle) => Promise<unknown> | unknown
  onEvent?: (event: SessionEvent) => void
  onError?: (payload: AgentErrorPayload) => void
  afterTurn?: (args: { turnEnd: TurnEndEvent | null, timedOut: boolean }) => Promise<unknown> | unknown
  beforeDispose?: () => Promise<unknown> | unknown
}

/**
 * Map a plugin cancel cause to a legal host cancel cause. `CANCEL_CAUSE`
 * returns an object whose literal `kind` is widened by the JS module; a kind
 * the host does not accept would make the agent loop throw, so an unknown one
 * is delivered as `user` (see `cancel-cause.ts`).
 */
function toCancelCause(cause: { kind: string, [field: string]: unknown }): CancelCause {
  const kind = cause.kind
  if (kind === 'parent' || kind === 'hook' || kind === 'disposed') return { ...cause, kind }
  return { ...cause, kind: 'user' }
}

export function createSessionLauncher({
  ctx, host, sessions, log = () => {}, cancelGraceMs = SESSION_CANCEL_GRACE_MS, archive = null, agentTools = null,
}: SessionLauncherOptions) {
  const grantTools = (agent: AgentHandle | undefined) => {
    try { agentTools?.grant?.(agent) } catch (error) {
      log(`session ${agent?.id ?? ''}: grant plugin tools failed: ${redact(errorText(error))}`)
    }
  }
  const revokeTools = (agent: AgentHandle | undefined) => {
    try { agentTools?.revoke?.(agent) } catch (error) {
      log(`session ${agent?.id ?? ''}: revoke plugin tools failed: ${redact(errorText(error))}`)
    }
  }
  const archiveCall = async (sessionId: string, call: { method: 'record' } | { method: 'touch', at?: number }) => {
    try {
      if (call.method === 'record') await archive?.record({ sessionId })
      else if (call.at === undefined) await archive?.touch(sessionId)
      else await archive?.touch(sessionId, call.at)
    } catch (error) {
      log(`session ${sessionId}: archive ${call.method} failed: ${redact(errorText(error))}`)
    }
  }

  async function disposeSession(handle: SessionHandle, sessionId: string) {
    // The plugin tools belong to this turn only, including a borrowed host
    // Agent: the user's own Session must not keep them after the turn.
    revokeTools(handle?.agent)
    // A host-kept Agent is only borrowed for one turn: leave it and its
    // children as the host has them.
    if (handle.adopted !== true) {
      try {
        const subagents = hostService<SubagentDrainService>(ctx, 'subagents')
        if (typeof subagents?.drainDescendants === 'function') await subagents.drainDescendants([handle.agent])
      } catch (error) {
        log(`session ${sessionId}: drain subagent sessions failed: ${redact(errorText(error))}`)
      }
    }
    try { await handle.dispose() } catch (error) {
      log(`session ${sessionId}: dispose failed: ${redact(errorText(error))}`)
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
  }: StartSessionOptions): SessionLifecycle {
    let resolveReady: (value: SessionOutcome) => void = () => {}
    let resolveDone: (value: SessionOutcome) => void = () => {}
    const ready = new Promise<SessionOutcome>(resolve => { resolveReady = resolve })
    const done = new Promise<SessionOutcome>(resolve => { resolveDone = resolve })
    let settleReady = (value: SessionOutcome) => { resolveReady(value); settleReady = () => {} }
    let settleDone = (value: SessionOutcome) => { resolveDone(value); settleDone = () => {} }

    let handle: SessionHandle | null = null
    let turnEnd: TurnEndEvent | null = null
    let timedOut = false
    let turnTimer: ReturnType<typeof setTimeout> | null = null
    let cancelTimer: ReturnType<typeof setTimeout> | null = null
    let resolveTurn: (value: TurnEndEvent) => void = () => {}
    const turnDone = new Promise<TurnEndEvent>(resolve => { resolveTurn = resolve })
    const onTurnEnd = (event: TurnEndEvent) => {
      if (!turnEnd) turnEnd = event
      resolveTurn(turnEnd)
    }
    const offEvent = ctx.on?.('session/event', (session, event) => {
      if (String(session?.id ?? '') !== String(sessionId)) return
      if (typeof onEvent === 'function') {
        try { onEvent(event) } catch (error) { log(`session ${sessionId}: event hook failed: ${redact(errorText(error))}`) }
      }
      if (event?.type === 'turn/start' || event?.type === 'turn/end') {
        const at = Number(event?.time)
        if (Number.isFinite(at)) void archiveCall(sessionId, { method: 'touch', at })
        else void archiveCall(sessionId, { method: 'touch' })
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
          try { onError(payload) } catch (error) { log(`session ${sessionId}: error hook failed: ${redact(errorText(error))}`) }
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
          log(`session ${sessionId}: before-dispose hook failed: ${redact(errorText(error))}`)
        }
      }
      await archiveCall(sessionId, { method: 'touch' })
      sessions.remove(sessionId)
      if (handle) await disposeSession(handle, sessionId)
    }
    const failure = (phase: SessionPhase, error: unknown): SessionOutcome => ({
      ok: false, phase, error: redact(errorText(error)),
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
            const live = hostService<AgentRegistryPort>(ctx, 'agents')?.get?.(sessionId)
            if (live !== adoptable) adoptable = undefined
            else if (live.status !== 'idle') {
              cleanupListeners()
              const outcome: SessionOutcome = { ok: false, phase: 'busy', error: 'host Agent is running' }
              settleReady(outcome)
              settleDone(outcome)
              return
            }
          }
          // Grant inside the Agent setup as well as after acquisition: setup
          // runs before the Agent is published, so the first model step of a
          // created or resumed Session already lists the plugin tools.
          const grantSetup = async (agentCtx: HostContext, agent: AgentHandle) => {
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
        if (handle.adopted !== true) await archiveCall(sessionId, { method: 'record' })
        if (abortIf?.()) {
          cleanupListeners()
          sessions.remove(sessionId)
          await disposeSession(handle, sessionId)
          const outcome: SessionOutcome = { ok: false, phase: 'aborted', aborted: true }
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
          try { handle?.agent.cancel(toCancelCause(CANCEL_CAUSE.timeout())) } catch {}
          cancelTimer = setTimeout(() => {
            // A fresh cause: the host may attach an error stack to the live one.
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
            log(`session ${sessionId}: after-turn hook failed: ${redact(errorText(error))}`)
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
