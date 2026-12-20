// Host-side Session operations shared by the Main Session and the Worker
// runner: create/resume an Agent, move its execution directory, deliver a
// user message and dispose it. Kept in one module so both paths obey the
// same stage-0 findings (preset mount on resume, workingDirectory after
// creation, no reuse of a previous Worker conversation).
import { randomUUID } from 'node:crypto'

export function createSessionHost(ctx, { log = () => {} } = {}) {
  const agents = ctx.get('agents')
  const sessionController = ctx.get('sessionController')
  const workingDirectory = ctx.get('workingDirectory')
  const agentPresets = ctx.get('agentPresets')
  const workspaceRegistry = ctx.get('workspaceRegistry')
  // Next event seq to inspect per Main Session; a Session checked once is
  // only re-scanned for events appended since (IM arrives per message).
  const checkedThrough = new Map()

  return {
    sessionController,
    workingDirectory,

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
    async createWorker({ sessionId, workspacePath, preset, model, cwd, setup }) {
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
