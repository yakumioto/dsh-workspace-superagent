// Host-side Session operations shared by every temporary Session: create a
// plugin-owned Agent with its preset and model, title it, deliver a user
// message and dispose it. Every temporary Session joins its Workspace after
// the first turn (never while blank, so the GUI's "New Session" cannot reuse
// it). Kept in one module so all paths obey the same stage-0 findings (preset
// mount and workingDirectory after creation or resume).
import { randomUUID } from 'node:crypto'
import { redact } from '../util/redact.ts'
import type {
  AgentHandle, AgentPresetService, AgentRegistryPort, AgentServicePort, CreateSessionOptions,
  HostContext, MessageLike, OwnedSessionHandle, SessionRegistryPort, SessionTitleService,
  SubagentService, WorkingDirectoryService, WorkspaceRegistryPort,
} from './ports.ts'

/** The message source kind every plugin Session delivers its prompts with. */
export const SESSION_SOURCE_KIND = 'superagent'

/**
 * Source kind of a steered Issue update. `user` makes the DSH GUI render the
 * message as a visible steering bubble; a plugin-specific kind would fold it
 * into the step's context injections. Run/Ticket identity rides in extra fields.
 */
export const ISSUE_UPDATE_SOURCE_KIND = 'user'

/**
 * What one delivered message carries beyond its text: the source kind the host
 * shows, plus the fields that name the Run, Ticket or inbound message.
 */
export interface MessageSourceOptions {
  kind?: string
  fields?: Record<string, unknown>
}

/** The parts of a plugin Session title; only the summary is shortened. */
export interface SessionTitleParts {
  type?: string
  object?: string
  summary?: string
  id?: string
  maxBytes?: number
}

/** One user message in the shape both delivery paths send to an Agent. */
function userMessage(text: string, source: MessageSourceOptions): MessageLike {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: source.kind ?? 'user', ...(source.fields ?? {}) },
  }
}
/** Cap a title at the host's UTF-8 byte budget without splitting a character. */
export function truncateSessionTitle(input: unknown, maxBytes = 80): string {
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
export function formatSessionTitle({ type, object, summary, id, maxBytes = 80 }: SessionTitleParts): string {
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

/**
 * Whether property reads are meaningful on a value: any object, and a function
 * (a thrown value may be one, and it can carry a `message`).
 */
function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

/** `error?.message` for a thrown value of unknown shape. */
function errorMessageOf(error: unknown): unknown {
  return isObject(error) ? error.message : undefined
}

/** `error?.name` for a thrown value of unknown shape. */
export function errorName(error: unknown): string | undefined {
  const name = isObject(error) ? error.name : undefined
  return typeof name === 'string' ? name : undefined
}

/** The text a log line shows for a thrown value: `String(error?.message ?? error)`. */
export function errorText(error: unknown): string {
  return String(errorMessageOf(error) ?? error)
}

/**
 * Resolve one host service. `HostContext.get` answers `unknown`, and a port in
 * `ports.ts` lists only the members this module calls, so answering with an
 * object is the whole narrowing; every member read below stays guarded (`?.`,
 * `typeof … === 'function'`) exactly as the untyped code guarded it.
 *
 * `isPort` is the predicate that does the narrowing: the host service is
 * matched by the name it was requested under, which is the only structural
 * evidence a plugin has for a service whose full shape lives in DSH.
 */
function isPort<T extends object>(value: unknown): value is T {
  return isObject(value)
}

export function hostService<T extends object>(ctx: HostContext, name: string): T | undefined {
  const value = ctx.get?.(name)
  return isPort<T>(value) ? value : undefined
}

/** Whether the host has archived this Session (archive set only; the log stays). */
export function sessionIsArchived(ctx: HostContext, sessionId: string): boolean {
  return new Set(hostService<WorkspaceRegistryPort>(ctx, 'workspaceRegistry')?.archivedSessionIds ?? [])
    .has(String(sessionId))
}

/** Whether this or another process currently holds a live Agent for the Session. */
export function sessionIsLive(ctx: HostContext, sessions: SessionRegistryPort, sessionId: string): boolean {
  return Boolean(sessions.get(sessionId) || hostService<AgentRegistryPort>(ctx, 'agents')?.get?.(sessionId))
}

/**
 * A live Agent kept by the host for this Session while the plugin owns none.
 * DSH keeps a Session opened in the GUI live (an idle Agent), so its mere
 * presence does not mean another owner is using it; an idle one accepts the
 * next message, a running one is busy.
 * @returns the idle host Agent, or undefined when no Agent answers or it runs.
 */
export function idleHostAgent(
  ctx: HostContext, sessions: SessionRegistryPort, sessionId: string,
): AgentHandle | undefined {
  if (sessions.get(sessionId)) return undefined
  const agent = hostService<AgentRegistryPort>(ctx, 'agents')?.get?.(sessionId)
  return agent?.status === 'idle' ? agent : undefined
}

/**
 * Whether the Session is in use by someone other than a borrowable idle host
 * Agent: a plugin-owned Agent, a running host Agent, or a write handle held by
 * another process (which this process cannot see as an Agent).
 */
export function sessionInUse(ctx: HostContext, sessions: SessionRegistryPort, sessionId: string): boolean {
  return sessionIsLive(ctx, sessions, sessionId) && idleHostAgent(ctx, sessions, sessionId) === undefined
}

/** Whether an open failure means another write handle already owns the Session. */
export function isSessionOwnedError(error: unknown): boolean {
  const name = String((isObject(error) ? error.name : undefined) ?? '')
  const message = String(errorMessageOf(error) ?? error ?? '')
  return name === 'SessionAlreadyOwnedError' || /already owned by an active write handle/i.test(message)
}

/**
 * The turn-boundary facts `ensureMember` reads to tell a started Session from a
 * blank one (the host's own boundary reader, `agents.turnBoundaryOf`).
 */
export interface TurnBoundary {
  /** Sequence of the step-opening turn start, or null when no turn is open. */
  openTurnStartSeq: number | null
  /** Turns this Session has already completed. */
  lastTurn: number
}

/**
 * The `agents` service as this module reads it: the factory half and the
 * registry half, plus the turn-boundary reader (not part of `ports.ts`, which
 * only names the members the Session modules share).
 */
export interface PluginAgentService extends AgentServicePort, AgentRegistryPort {
  turnBoundaryOf?(session: unknown): TurnBoundary | null | undefined
}

/** What one `createOwnedSession` call may carry; only the id is required. */
export interface CreateOwnedSessionOptions {
  sessionId: string
  resume?: boolean
  workspacePath?: string
  preset?: string
  model?: NonNullable<CreateSessionOptions['agentOptions']>
  cwd?: string
  title?: string
  previousTitle?: string | null
  setup?: (agentCtx: HostContext, agent: AgentHandle) => unknown
}

/**
 * A Session as the launcher drives it: the host's handle plus what this module
 * reports about it — whether the plugin's title is on it, and whether the Agent
 * is a host-kept one the plugin only borrows for one turn.
 */
export interface SessionHandle extends OwnedSessionHandle {
  titleApplied: boolean
  adopted?: true
}

/** The host-side verbs `createSessionHost` hands every Session path. */
export interface SessionHost {
  sessionController: unknown
  workingDirectory: WorkingDirectoryService | undefined
  adopt(agent: AgentHandle, options?: { title?: string, previousTitle?: string | null }): Promise<SessionHandle>
  detach(workspaceId: string, sessionId: string): Promise<void>
  ensureMember(workspaceId: string, agent: AgentHandle): Promise<void>
  ensureTitle(agent: AgentHandle, title: unknown, options?: { previousTitle?: string | null }): Promise<boolean>
  createOwnedSession(options: CreateOwnedSessionOptions): Promise<SessionHandle>
  deliver(agent: AgentHandle, text: string, source?: MessageSourceOptions): string
  steer(agent: AgentHandle, text: string, source?: MessageSourceOptions): string
}

export function createSessionHost(
  ctx: HostContext, { log = () => {} }: { log?: (message: string) => void } = {},
): SessionHost {
  const agents = hostService<PluginAgentService>(ctx, 'agents')
  const sessionController = ctx.get?.('sessionController')
  const workingDirectory = hostService<WorkingDirectoryService>(ctx, 'workingDirectory')
  const agentPresets = hostService<AgentPresetService>(ctx, 'agentPresets')
  const workspaceRegistry = hostService<WorkspaceRegistryPort>(ctx, 'workspaceRegistry')
  // Memberships deferred until the Session is no longer blank (its first
  // turn/start). DSH's GUI "New Session" reuses the first blank member of a
  // Workspace, so a plugin Session stays out until it has started a turn.
  const pendingAttach = new Map<string, string>() // sessionId -> workspaceId

  async function attach(workspaceId: string, sessionId: string): Promise<boolean> {
    const workspace = workspaceRegistry?.get?.(workspaceId)
    if (!workspace?.attachSession) return false
    try {
      await workspace.attachSession(sessionId)
      return true
    } catch (error) {
      log(`attach session ${sessionId} to workspace ${workspaceId} failed: ${errorText(error)}`)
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
        log(`detach session ${sessionId} from workspace ${workspaceId} failed: ${errorText(error)}`)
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
        log(`read turn boundary of session ${sessionId} failed: ${errorText(error)}`)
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
      const titles = hostService<SessionTitleService>(ctx, 'sessionTitle')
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
        log(`title session ${agent.id} failed: ${errorText(error)}`)
        return false
      }
      return false
    },

    /** Create a plugin-owned Agent with its disposable handle. */
    async createOwnedSession({
      sessionId, resume = false, workspacePath, preset, model, cwd, title, previousTitle, setup,
    }) {
      const agentOptions = model?.provider && model?.model
        ? { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
        : undefined
      const options: Pick<CreateSessionOptions, 'agentOptions' | 'setup'> = {
        ...(agentOptions ? { agentOptions } : {}),
        setup: async (agentCtx, agent) => {
          if (preset && agentPresets?.mount) await agentPresets.mount(agentCtx, preset)
          if (setup) await setup(agentCtx, agent)
        },
      }
      // The Agent service is a core host service: a host without it fails here,
      // before any Session exists to dispose.
      const agentService = agents
      if (agentService === undefined) throw new TypeError('the host provides no agents service')
      const handle = resume
        ? await agentService.resume({ resumeSessionId: sessionId, ...options })
        : await agentService.create({
          sessionId, meta: { cwd: workspacePath, ...(preset ? { agentPreset: preset } : {}) }, ...options,
        })
      try {
        // A fresh Session is always titled. A resumed Session is retitled only
        // when the caller knows the plugin's own previous title (an IM
        // conversation whose topic changed); ensureTitle still respects a human
        // rename, and a Worker resume passes no previous title.
        const titled = title && (!resume || previousTitle !== undefined)
          ? await this.ensureTitle(handle.agent, title, { previousTitle }) : false
        if (cwd) {
          if (workingDirectory === undefined) throw new TypeError('the host provides no workingDirectory service')
          await workingDirectory.set(handle.agent, cwd)
        }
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
export async function runningDescendantSessions(
  ctx: HostContext, sessionId: string, log: (message: string) => void = () => {},
): Promise<string[]> {
  try {
    const subagents = hostService<SubagentService>(ctx, 'subagents')
    if (typeof subagents?.listDescendants !== 'function') return []
    const descendants = await subagents.listDescendants(sessionId)
    const ids = new Set((Array.isArray(descendants) ? descendants : [])
      .filter(entry => entry?.kind === 'child')
      .map(entry => String(entry.id)))
    if (ids.size === 0) return []
    return (hostService<AgentRegistryPort>(ctx, 'agents')?.list?.() ?? [])
      .filter(agent => ids.has(String(agent.id)) && agent.status === 'running')
      .map(agent => String(agent.id))
  } catch (error) {
    log(`session ${sessionId}: could not read subagent descendants: ${redact(errorText(error))}`)
    return []
  }
}
