// @ts-nocheck
// Host-side Session operations shared by every temporary Session: create a
// plugin-owned Agent with its preset and model, title it, deliver a user
// message and dispose it. Every temporary Session joins its Workspace after
// the first turn (never while blank, so the GUI's "New Session" cannot reuse
// it). Kept in one module so all paths obey the same stage-0 findings (preset
// mount and workingDirectory after creation or resume).
import { randomUUID } from 'node:crypto'
import { redact } from '../util/redact.ts'

/** The message source kind every plugin Session delivers its prompts with. */
export const SESSION_SOURCE_KIND = 'superagent'

/**
 * Source kind of a steered Issue update. `user` makes the DSH GUI render the
 * message as a visible steering bubble; a plugin-specific kind would fold it
 * into the step's context injections. Run/Ticket identity rides in extra fields.
 */
export const ISSUE_UPDATE_SOURCE_KIND = 'user'


/** One user message in the shape both delivery paths send to an Agent. */
function userMessage(text, source) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: source.kind ?? 'user', ...(source.fields ?? {}) },
  }
}
/** Cap a title at the host's UTF-8 byte budget without splitting a character. */
export function truncateSessionTitle(input, maxBytes = 80) {
  const text = String(input ?? '').replace(/\s+/gu, ' ').trim()
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let used = 0
  let out = ''
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    out += character
    used += bytes
  }
  return out.trimEnd()
}

/** The fixed separator between the parts of a plugin Session title. */
export const SESSION_TITLE_SEPARATOR = ' · '

/**
 * Build the one title format every plugin Session uses:
 * `类型 · 对象 · 摘要 · 短 id` (the object is omitted when there is none).
 * The type label describes what this Session is doing; the label, object and
 * short id are fixed, and only the summary is shortened to fit the 80-byte
 * budget (a shortened summary ends with `…`).
 */
export function formatSessionTitle({ type, object, summary, id, maxBytes = 80 }) {
  const head = [type, object].filter(Boolean).join(SESSION_TITLE_SEPARATOR)
  const tail = String(id ?? '')
  const fixed = [head, tail].filter(Boolean).join(SESSION_TITLE_SEPARATOR)
  const clean = truncateSessionTitle(summary)
  const room = maxBytes - Buffer.byteLength(fixed, 'utf8')
    - (clean && head ? Buffer.byteLength(SESSION_TITLE_SEPARATOR, 'utf8') : 0)
  let part = clean
  if (clean && Buffer.byteLength(clean, 'utf8') > room) {
    const budget = room - Buffer.byteLength('…', 'utf8')
    part = budget > 0 ? `${truncateSessionTitle(clean, budget).trimEnd()}…` : ''
  }
  return [type, object, part, tail].filter(Boolean).join(SESSION_TITLE_SEPARATOR)
}

/** Whether the host has archived this Session (archive set only; the log stays). */
export function sessionIsArchived(ctx, sessionId) {
  return new Set(ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).has(String(sessionId))
}

/** Whether this or another process currently holds a live Agent for the Session. */
export function sessionIsLive(ctx, sessions, sessionId) {
  return Boolean(sessions.get(sessionId) || ctx.get('agents')?.get?.(sessionId))
}

/**
 * A live Agent kept by the host for this Session while the plugin owns none.
 * DSH keeps a Session opened in the GUI live (an idle Agent), so its mere
 * presence does not mean another owner is using it; an idle one accepts the
 * next message, a running one is busy.
 * @returns the idle host Agent, or undefined when no Agent answers or it runs.
 */
export function idleHostAgent(ctx, sessions, sessionId) {
  if (sessions.get(sessionId)) return undefined
  const agent = ctx.get('agents')?.get?.(sessionId)
  return agent?.status === 'idle' ? agent : undefined
}

/**
 * Whether the Session is in use by someone other than a borrowable idle host
 * Agent: a plugin-owned Agent, a running host Agent, or a write handle held by
 * another process (which this process cannot see as an Agent).
 */
export function sessionInUse(ctx, sessions, sessionId) {
  return sessionIsLive(ctx, sessions, sessionId) && idleHostAgent(ctx, sessions, sessionId) === undefined
}

/** Whether an open failure means another write handle already owns the Session. */
export function isSessionOwnedError(error) {
  const name = String(error?.name ?? '')
  const message = String(error?.message ?? error ?? '')
  return name === 'SessionAlreadyOwnedError' || /already owned by an active write handle/i.test(message)
}

export function createSessionHost(ctx, { log = () => {} } = {}) {
  const agents = ctx.get('agents')
  const sessionController = ctx.get('sessionController')
  const workingDirectory = ctx.get('workingDirectory')
  const agentPresets = ctx.get('agentPresets')
  const workspaceRegistry = ctx.get('workspaceRegistry')
  // Memberships deferred until the Session is no longer blank (its first
  // turn/start). DSH's GUI "New Session" reuses the first blank member of a
  // Workspace, so a plugin Session stays out until it has started a turn.
  const pendingAttach = new Map() // sessionId -> workspaceId

  async function attach(workspaceId, sessionId) {
    const workspace = workspaceRegistry?.get?.(workspaceId)
    if (!workspace?.attachSession) return false
    try {
      await workspace.attachSession(sessionId)
      return true
    } catch (error) {
      log(`attach session ${sessionId} to workspace ${workspaceId} failed: ${String(error?.message ?? error)}`)
      return false
    }
  }

  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/start') return
      const sessionId = String(session?.id ?? '')
      const workspaceId = pendingAttach.get(sessionId)
      if (workspaceId === undefined) return
      pendingAttach.delete(sessionId)
      // A failed attach (for example a transient missing directory) is retried
      // on the Session's next turn start instead of being lost.
      void attach(workspaceId, sessionId).then(ok => {
        if (!ok) pendingAttach.set(sessionId, workspaceId)
      })
    })
    const offDisposed = ctx.on('session/disposed', (session) => {
      pendingAttach.delete(String(session?.id ?? ''))
    })
    ctx.effect?.(() => () => { off?.(); offDisposed?.() })
  }

  return {
    sessionController,
    workingDirectory,

    /**
     * Wrap a live Agent the host already holds so the launcher can deliver a
     * turn into it. The plugin takes no ownership: disposing is a no-op and
     * the Agent stays with the host.
     */
    async adopt(agent, { title, previousTitle } = {}) {
      const titleApplied = title && previousTitle !== undefined
        ? await this.ensureTitle(agent, title, { previousTitle }) : false
      return { agent, titleApplied, adopted: true, dispose: async () => {} }
    },

    /** Exclude a still-blank plugin Session from the Workspace's blank-Session reuse pool. */
    async detach(workspaceId, sessionId) {
      const workspace = workspaceRegistry?.get?.(workspaceId)
      if (!workspace?.detachSession) return
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        log(`detach session ${sessionId} from workspace ${workspaceId} failed: ${String(error?.message ?? error)}`)
      }
    },

    /**
     * Keep the Session out of the blank-Session reuse pool until its first
     * turn starts, then attach it to its Workspace: a started Session is
     * never a "New Session" candidate, so it appears in the workspace's list
     * without ever being taken over.
     */
    async ensureMember(workspaceId, agent) {
      if (!workspaceId || !agent) return
      const sessionId = String(agent.id)
      let started = false
      try {
        const boundary = agents?.turnBoundaryOf?.(agent.session)
        started = boundary !== undefined && boundary !== null
          && (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0)
      } catch (error) {
        log(`read turn boundary of session ${sessionId} failed: ${String(error?.message ?? error)}`)
      }
      if (!started) {
        await this.detach(workspaceId, sessionId)
        pendingAttach.set(sessionId, workspaceId)
        return
      }
      pendingAttach.delete(sessionId)
      if (!(await attach(workspaceId, sessionId))) pendingAttach.set(sessionId, workspaceId)
    },

    /**
     * Give a plugin-owned Session a readable title. A title the user already
     * set (the title service pins it) is never overwritten, except the plugin's
     * own previous title (`previousTitle`) when a Session is titled again on a
     * later turn.
     */
    async ensureTitle(agent, title, { previousTitle } = {}) {
      const clean = truncateSessionTitle(title)
      if (!clean || !agent?.session) return false
      const titles = ctx.get('sessionTitle')
      try {
        const current = titles?.get?.(agent.session)
        // A human rename pins the title. The plugin only replaces its own
        // previous title (`previousTitle`), never a title the user set.
        if (current?.source?.kind === 'user' && current.title !== previousTitle) return false
        if (current?.title === clean) return true
        if (titles?.rename) {
          titles.rename(agent.session, clean)
          return true
        }
      } catch (error) {
        log(`title session ${agent.id} failed: ${String(error?.message ?? error)}`)
        return false
      }
      return false
    },

    /** Create a plugin-owned Agent with its disposable handle. */
    async createOwnedSession({ sessionId, resume = false, workspacePath, preset, model, cwd, title, previousTitle, setup }) {
      const agentOptions = model?.provider && model?.model
        ? { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
        : undefined
      const options = {
        ...(agentOptions ? { agentOptions } : {}),
        setup: async (agentCtx, agent) => {
          if (preset && agentPresets?.mount) await agentPresets.mount(agentCtx, preset)
          if (setup) await setup(agentCtx, agent)
        },
      }
      const handle = resume
        ? await agents.resume({ resumeSessionId: sessionId, ...options })
        : await agents.create({
          sessionId, meta: { cwd: workspacePath, ...(preset ? { agentPreset: preset } : {}) }, ...options,
        })
      try {
        // A fresh Session is always titled. A resumed Session is retitled only
        // when the caller knows the plugin's own previous title (an IM
        // conversation whose topic changed); ensureTitle still respects a human
        // rename, and a Worker resume passes no previous title.
        const titled = title && (!resume || previousTitle !== undefined)
          ? await this.ensureTitle(handle.agent, title, { previousTitle }) : false
        if (cwd) await workingDirectory.set(handle.agent, cwd)
        return Object.assign(handle, { titleApplied: titled })
      } catch (error) {
        await handle.dispose()
        throw error
      }
    },

    /** Deliver a message to a live Agent; followup queues a turn. */
    deliver(agent, text, source = { kind: 'user' }) {
      const message = userMessage(text, source)
      agent.followup(message)
      return message.id
    },

    /**
     * Steer a live Agent's current turn: the message goes into the next-step
     * inbox and is consumed at the nearest step boundary instead of queued as
     * a separate turn (agent.steer). Returns the message id; throws when the
     * Agent cannot accept steering so the caller can fall back to pending.
     */
    steer(agent, text, source = { kind: 'user' }) {
      if (typeof agent?.steer !== 'function') throw new Error('agent cannot be steered')
      const message = userMessage(text, source)
      agent.steer(message)
      return message.id
    },
  }
}

/**
 * Subagent descendants of this Session that are inside a turn right now: the
 * ids returned by the host's own descendant listing whose live Agent is still
 * running. A child parked between turns has an Agent but is not running; the
 * listing's own `activity` field only says a live Agent exists, so the Agent
 * registry's status is what decides.
 * Returns an empty list when the host cannot answer (a subagent service that
 * cannot list descendants must never block every report; ADR 0040).
 */
export async function runningDescendantSessions(ctx, sessionId, log = () => {}) {
  try {
    const subagents = ctx.get('subagents')
    if (typeof subagents?.listDescendants !== 'function') return []
    const descendants = await subagents.listDescendants(sessionId)
    const ids = new Set((Array.isArray(descendants) ? descendants : [])
      .filter(entry => entry?.kind === 'child')
      .map(entry => String(entry.id)))
    if (ids.size === 0) return []
    return (ctx.get('agents')?.list?.() ?? [])
      .filter(agent => ids.has(String(agent.id)) && agent.status === 'running')
      .map(agent => String(agent.id))
  } catch (error) {
    log(`session ${sessionId}: could not read subagent descendants: ${redact(String(error?.message ?? error))}`)
    return []
  }
}
