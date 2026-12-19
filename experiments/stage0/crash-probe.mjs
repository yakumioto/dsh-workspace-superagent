// E2 supplement: crash-orphaned turn (SIGKILL while a turn is in flight).
// phase=start : open one worker session, start a turn whose mock LLM blocks forever,
//               write the session id, then hang until killed.
// phase=inspect: (new process) read the stored session and try agents.resume.
import { writeFileSync, readFileSync } from 'node:fs'
export const name = 'e0-crash-probe'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm', 'workingDirectory', 'agentPresets']
export function apply(ctx) {
  const phase = process.env.E0_CRASH_PHASE
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      const msgs = options.messages ?? []
      const last = msgs[msgs.length - 1]
      if (last?.role === 'user' && JSON.stringify(last.content).includes('E0-HANG')) {
        // emit a partial text block, then never finish (the process will be SIGKILLed).
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'working...' }
        await new Promise(() => {})
        return
      }
      const callId = 'crash-call-' + Date.now()
      const args = JSON.stringify({ command: 'sleep 30', description: 'Long sleep that will be killed' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'bash', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'bash', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  ctx.llm.registerAdapter(['e0mock'], adapter)
  setTimeout(async () => {
    if (phase === 'start') {
      try {
        const ws = await ctx.workspaceRegistry.create('/tmp/e0-work/main')
        const created = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
        const res = await ctx.sessionController.resolveAgent(created.sessionId)
        const agent = res.agent
        agent.model.select({ provider: 'e0mock', model: 'e0-model' })
        await ctx.workingDirectory.set(agent, '/tmp/e0-work/wt-a')
        await ctx.sessionController.prompt({ requestId: 'crash-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'E0-HANG please hang' }] }, new AbortController().signal)
        writeFileSync('/tmp/e0-dsh/crash-id.json', JSON.stringify({ sessionId: created.sessionId }))
        // stay alive; the harness will SIGKILL us mid-turn
      } catch (e) { writeFileSync('/tmp/e0-dsh/crash-id.json', JSON.stringify({ error: String(e?.stack ?? e) })) }
      return
    }
    // inspect
    const { sessionId } = JSON.parse(readFileSync('/tmp/e0-dsh/crash-id.json', 'utf8'))
    const out = { at: new Date().toISOString(), sessionId }
    try {
      const st = await ctx.sessionController.state({ sessionId }, new AbortController().signal)
      out.stateBeforeResume = { active: st.active, running: st.running, cursor: st.cursor }
      const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 200 }, new AbortController().signal)
      const evs = page.records.map(r => r.event ?? r)
      out.beforeResumeTypes = evs.map(e => e.type + ':' + (e.data?.reason?.kind ?? ''))
      out.beforeResumeLast = evs.slice(-5).map(e => ({ type: e.type, reason: e.data?.reason ?? null }))
      try {
        const h = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'e0mock', model: 'e0-model' } })
        out.resumed = true
        const evs2 = h.agent.session.snapshotEvents()
        out.afterResumeLast = evs2.slice(-6).map(e => ({ seq: e.seq, type: e.type, reason: e.data?.reason ?? null }))
        out.afterResumeTurnEnds = evs2.filter(e => e.type === 'turn/end').map(e => e.data.reason)
        out.afterResumeToolResults = evs2.filter(e => e.type === 'tool/result').map(e => ({ callId: e.data.message?.toolCallId, isError: e.data.message?.isError ?? false, text: (e.data.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 200) }))
        await h.dispose()
      } catch (e) { out.resumeError = String(e?.stack ?? e) }
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/crash-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 300)
  }, 1500)
}
