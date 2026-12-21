// Host-side Session operations shared by the Main Session and the Worker
// runner: create/resume an Agent, move its execution directory, deliver a
// user message and dispose it. Kept in one module so both paths obey the
// same stage-0 findings (preset mount on resume, workingDirectory after
// creation, no reuse of a previous Worker conversation).
import { randomUUID } from 'node:crypto'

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

export function createSessionHost(ctx, { log = () => {} } = {}) {
  const agents = ctx.get('agents')
  const sessionController = ctx.get('sessionController')
  const workingDirectory = ctx.get('workingDirectory')
  const agentPresets = ctx.get('agentPresets')
  const workspaceRegistry = ctx.get('workspaceRegistry')
  // Next event seq to inspect per Main Session; a Session checked once is
  // only re-scanned for events appended since (IM arrives per message).
  const checkedThrough = new Map()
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
     * Whether a Session is in DSH's registry-global archive set. An archived
     * Session is blocked by DSH's gate from running model steps, so a bound
     * Main Session that a human archived must be replaced, not resumed.
     */
    isArchived(sessionId) {
      try {
        return workspaceRegistry?.archivedSessionIds?.includes?.(sessionId) === true
      } catch (error) {
        log(`read archive set failed: ${String(error?.message ?? error)}`)
        return false
      }
    },

    /**
     * Exclude a Main Session from the Workspace's blank-Session reuse pool.
     * DSH's GUI "New Session" reuses the first blank, unarchived member of a
     * Workspace (`sessionController.create` / `createInWorkspace`). A Main
     * Session stays blank until its first IM message, so leaving it attached
     * lets a human's "New Session" take it over and receive IM traffic. A
     * Main Session is still reachable by id for resume even when detached.
     */
    async detachMain(workspaceId, sessionId) {
      const workspace = workspaceRegistry?.get?.(workspaceId)
      if (!workspace?.detachSession) return
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        log(`detach main session ${sessionId} from workspace ${workspaceId} failed: ${String(error?.message ?? error)}`)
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
        await this.detachMain(workspaceId, sessionId)
        pendingAttach.set(sessionId, workspaceId)
        return
      }
      pendingAttach.delete(sessionId)
      if (!(await attach(workspaceId, sessionId))) pendingAttach.set(sessionId, workspaceId)
    },

    /**
     * Give a plugin-owned Session a readable title. A title the user already
     * set (the title service pins it) is never overwritten.
     */
    async ensureTitle(agent, title) {
      const clean = truncateSessionTitle(title)
      if (!clean || !agent?.session) return
      const titles = ctx.get('sessionTitle')
      try {
        const current = titles?.get?.(agent.session)
        if (current !== undefined && current?.source?.kind === 'user') return
        if (titles?.rename) {
          titles.rename(agent.session, clean)
          return
        }
      } catch (error) {
        log(`title session ${agent.id} failed: ${String(error?.message ?? error)}`)
        return
      }
    },

    /** Fields for `agents.create`/`sessionController.create`. */
    presetSetup(preset) {
      return async (agentCtx) => {
        if (agentPresets?.mount && preset) await agentPresets.mount(agentCtx, preset)
      }
    },

    /** Create a fresh Main Session for a Workspace, outside its session membership. */
    async createMain(workspaceId, preset, workspacePath) {
      // Creating by `cwd` instead of `workspaceId` keeps the Main Session out
      // of the Workspace's membership from the start: DSH's GUI "New Session"
      // reuses the first blank member, and a Main Session is blank until its
      // first IM message. `cwd` is the Workspace's own path, so files and
      // project rules still resolve there.
      const cwd = workspaceRegistry?.get?.(workspaceId)?.path ?? workspacePath
      if (!cwd) throw new Error(`create main session failed: workspace ${workspaceId} has no path`)
      const created = await sessionController.create({ cwd, agentPreset: preset })
      const resolved = await sessionController.resolveAgent(created.sessionId)
      if ('error' in resolved) throw new Error(`resolve main session failed: ${JSON.stringify(resolved.error).slice(0, 200)}`)
      return resolved.agent
    },

    /**
     * Whether a bound Main Session was taken over by a human GUI conversation:
     * a `user/message` whose `source.kind` is `user` (an IM or plugin message
     * carries `superagent-im` / plugin kinds instead). Such a Session is no
     * longer plugin-only, so IM traffic must not enter it.
     */
    async takenOverByHuman(agent) {
      const session = agent?.session
      if (!session?.readEvents) return false
      const id = String(agent.id)
      const from = checkedThrough.get(id) ?? 0
      try {
        const events = await session.readEvents(from)
        let found = false
        let next = from
        for (const event of events) {
          if (typeof event.seq === 'number') next = Math.max(next, event.seq + 1)
          if (event.type === 'user/message' && event.data?.source?.kind === 'user') found = true
        }
        checkedThrough.set(id, next)
        if (found) checkedThrough.delete(id)
        return found
      } catch (error) {
        log(`inspect main session ${id} failed: ${String(error?.message ?? error)}`)
        return false
      }
    },

    /** Resume an existing Main Session by id, remounting its preset. */
    async resumeMain(sessionId, preset, setup) {
      const existing = agents.get(sessionId)
      if (existing) return existing
      let handle
      try {
        handle = await agents.resume({
          resumeSessionId: sessionId,
          setup: setup ?? this.presetSetup(preset),
        })
      } catch (error) {
        log(`resume main session ${sessionId} failed: ${String(error?.message ?? error)}`)
        return null
      }
      return handle.agent
    },

    /** Create a Worker Agent that the plugin owns (so it can dispose it). */
    async createWorker({ sessionId, workspacePath, preset, model, cwd, title, setup }) {
      const agentOptions = model?.provider && model?.model
        ? { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
        : undefined
      const handle = await agents.create({
        sessionId,
        meta: { cwd: workspacePath, ...(preset ? { agentPreset: preset } : {}) },
        ...(agentOptions ? { agentOptions } : {}),
        setup: async (agentCtx, agent) => {
          if (preset && agentPresets?.mount) await agentPresets.mount(agentCtx, preset)
          if (setup) await setup(agentCtx, agent)
        },
      })
      if (title) await this.ensureTitle(handle.agent, title)
      if (cwd) await workingDirectory.set(handle.agent, cwd)
      return handle
    },

    /** Deliver a message to a live Agent; followup queues a turn. */
    deliver(agent, text, source = { kind: 'user' }) {
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: source.kind ?? 'user', ...(source.fields ?? {}) },
      }
      agent.followup(message)
      return message.id
    },
  }
}
