// E2 supplement: two queued followups in a row -> observe agent/status,
// turn/start & turn/end, whenIdle timing, and sessionController.wait() across turns.
import { writeFileSync } from 'node:fs'
export const name = 'e0-multi-turn'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm', 'workingDirectory', 'agentPresets']
export function apply(ctx) {
  const t0 = Date.now()
  const log = []
  const seen = []
  let inFlight = 0
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      const msgs = options.messages ?? []
      const last = msgs[msgs.length - 1]
      log.push({ at: Date.now() - t0, call: true, lastRole: last?.role, inFlight })
      if (last?.role !== 'tool' && !seen.includes('c1')) {
        seen.push('c1')
        const id = 'mt-call-1'
        const args = JSON.stringify({ command: 'sleep 2', description: 'Sleep two seconds' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'done ' + (seen.includes('c2') ? 'second' : 'first') }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      if (!seen.includes('c2')) seen.push('c2')
    },
  }
  ctx.llm.registerAdapter(['e0mock'], adapter)

  setTimeout(async () => {
    const out = { at: new Date().toISOString(), log: [], statuses: [], turns: [], samples: [] }
    try {
      const ws = await ctx.workspaceRegistry.create('/tmp/e0-work/main')
      const created = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
      const res = await ctx.sessionController.resolveAgent(created.sessionId)
      const agent = res.agent
      agent.model.select({ provider: 'e0mock', model: 'e0-model' })
      await ctx.workingDirectory.set(agent, '/tmp/e0-work/wt-a')

      ctx.on('agent/status', ({ agent: a, status }) => {
        if (String(a.id) === created.sessionId) out.statuses.push({ at: Date.now() - t0, status })
      })
      ctx.on('session/event', (session, event) => {
        if (String(session.id) === created.sessionId && (event.type === 'turn/start' || event.type === 'turn/end')) {
          out.turns.push({ at: Date.now() - t0, type: event.type, data: event.data })
        }
      })
      const idle = agent.whenIdle().then(() => ({ at: Date.now() - t0 }))
      const waitP = ctx.sessionController.wait({ sessionId: created.sessionId, timeoutMs: 30000 }, new AbortController().signal)
        .then(v => ({ at: Date.now() - t0, reason: v.reason }))
      await ctx.sessionController.prompt({ requestId: 'mt-1-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'first: run the sleep tool' }] }, new AbortController().signal)
      await ctx.sessionController.prompt({ requestId: 'mt-2-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'second: just say done' }] }, new AbortController().signal)
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 250))
        const st = await ctx.sessionController.state({ sessionId: created.sessionId }, new AbortController().signal)
        out.samples.push({ at: Date.now() - t0, running: st.running, queue: st.queue?.length ?? null })
      }
      out.idle = await idle
      out.wait = await waitP
      out.turns = out.turns
      out.log = log
      out.finalMessages = agent.session.deriveMessages().filter(m => m.role === 'assistant').map(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 40))
      await ctx.agents.get(created.sessionId)?.cancel({ kind: 'user' })
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/multi-turn-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 300)
  }, 1500)
}
