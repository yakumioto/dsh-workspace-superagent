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

  return {
    sessionController,
    workingDirectory,

    /** Fields for `agents.create`/`sessionController.create`. */
    presetSetup(preset) {
      return async (agentCtx) => {
        if (agentPresets?.mount && preset) await agentPresets.mount(agentCtx, preset)
      }
    },

    /** Create a fresh Session in a Workspace (used for the Main Session). */
    async createMain(workspaceId, preset) {
      const created = await sessionController.create({ workspaceId, agentPreset: preset })
      const resolved = await sessionController.resolveAgent(created.sessionId)
      if ('error' in resolved) throw new Error(`resolve main session failed: ${JSON.stringify(resolved.error).slice(0, 200)}`)
      return resolved.agent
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
