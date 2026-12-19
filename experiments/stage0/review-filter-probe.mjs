// Can a scoped agent/pre-step listener replace the PR worktree's AGENTS.md message
// with the trusted main-branch version before the model sees it?
import { readFileSync, writeFileSync } from 'node:fs'
export const name = 'e0-review-filter'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'workingDirectory', 'llm', 'agentPresets', 'tools', 'fs']
export function apply(ctx) {
  const requests = []
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      const all = JSON.stringify([options.system ?? '', ...(options.messages ?? []).map(m => ({ role: m.role, content: m.content, source: m.source }))])
      requests.push({ hasTrusted: all.includes('AGENTS E1 MARKER'), hasUntrusted: all.includes('AGENTS PR UNTRUSTED MARKER') })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  ctx.llm.registerAdapter(['e0mock'], adapter)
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
      const trusted = readFileSync('/tmp/e0-work/main/AGENTS.md', 'utf8')

      // Scoped listener on the review agent: rewrite agent-instructions messages.
      agent.ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (decision.kind !== 'enter') return decision
        const rewritten = []
        for (const m of decision.messages) {
          if (m.source?.kind === 'agent-instructions') {
            const text = m.content.map(b => b.type === 'text' ? b.text : '').join('')
            if (text.includes('PR UNTRUSTED')) {
              rewritten.push({ ...m, content: [{ type: 'text', text: `Trusted project instructions (main branch):\n${trusted}` }] })
              continue
            }
          }
          rewritten.push(m)
        }
        return { ...decision, messages: rewritten }
      }, { prepend: true })

      const end = new Promise((resolve) => {
        ctx.on('session/event', (s, e) => { if (String(s.id) === created.sessionId && e.type === 'turn/end') resolve(e.data.reason) })
      })
      await ctx.sessionController.prompt({ requestId: 'review-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'review this PR' }] }, new AbortController().signal)
      out.turnEnd = await end
      out.firstRequest = requests[0] ?? null
      await ctx.agents.get(created.sessionId)?.cancel({ kind: 'user' })
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/review-filter-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
