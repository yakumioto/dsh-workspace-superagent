// E3 supplement: external-PR review stance. A read-only session whose working
// directory is a detached PR worktree: which AGENTS.md reaches the model?
import { writeFileSync } from 'node:fs'
export const name = 'e0-review-agents'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'workingDirectory', 'llm', 'agentPresets', 'tools']
export function apply(ctx) {
  const { llm } = ctx
  const requests = []
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      const all = JSON.stringify([options.system ?? '', ...(options.messages ?? []).map(m => m.content)])
      requests.push({ hasTrusted: all.includes('AGENTS E1 MARKER'), hasUntrusted: all.includes('AGENTS PR UNTRUSTED MARKER'), tools: (options.tools ?? []).map(t => t.name) })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  llm.registerAdapter(['e0mock'], adapter)
  setTimeout(async () => {
    const out = { at: new Date().toISOString() }
    try {
      const ws = await ctx.workspaceRegistry.create('/tmp/e0-work/main')
      const created = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
      const res = await ctx.sessionController.resolveAgent(created.sessionId)
      if ('error' in res) throw new Error(JSON.stringify(res.error))
      const agent = res.agent
      agent.model.select({ provider: 'e0mock', model: 'e0-model' })
      await ctx.workingDirectory.set(agent, '/tmp/e0-work/pr-99')
      ctx.get('permissionPresets')?.set(agent.session, 'read-only')
      agent.ctx.tools.restrict({ deny: ['bash', 'write', 'edit', 'apply_patch'] })
      out.wd = ctx.workingDirectory.get(agent.session)
      const end = new Promise((resolve) => {
        ctx.on('session/event', (s, e) => { if (String(s.id) === created.sessionId && e.type === 'turn/end') resolve(e.data.reason) })
      })
      await ctx.sessionController.prompt({ requestId: 'review-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'review this PR' }] }, new AbortController().signal)
      out.turnEnd = await end
      out.firstRequest = requests[0] ?? null
      out.toolsAfterRestrict = requests[0]?.tools ?? null
      await ctx.agents.get(created.sessionId)?.cancel({ kind: 'user' })
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/review-agents-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
