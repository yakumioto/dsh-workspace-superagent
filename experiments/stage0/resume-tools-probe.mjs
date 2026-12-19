// 重启后 resume 一个已 dispose 的会话：对照「不传 setup」与「setup 里重新 mount 预设」，
// 看新轮次模型请求里工具表是否有内容（验证恢复时是否必须重挂预设）。
import { writeFileSync } from 'node:fs'
export const name = 'e0-resume-tools'
export const inject = ['sessions', 'sessionController', 'agents', 'llm', 'agentPresets']
export function apply(ctx) {
  const { llm, agentPresets, agents } = ctx
  let calls = 0
  const firstTools = { value: null }
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      calls++
      if (calls === 1) firstTools.value = (options.tools ?? []).map(t => t.name)
      const msgs = options.messages ?? []
      const last = msgs[msgs.length - 1]
      if (last?.role === 'tool') {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const callId = 'resume-call-' + calls
      const args = JSON.stringify({ file_path: 'resume-probe.txt', content: 'written after resume' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'write', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'write', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  llm.registerAdapter(['e0mock-resume'], adapter)

  setTimeout(async () => {
    const id = process.env.E0_RESUME_ID
    const mode = process.env.E0_RESUME_MODE
    const out = { at: new Date().toISOString(), mode, id }
    try {
      const handle = await agents.resume({
        resumeSessionId: id,
        agentOptions: { provider: 'e0mock-resume', model: 'e0-model' },
        setup: mode === 'composed' ? async (agentCtx) => { await agentPresets.mount(agentCtx, 'standard') } : undefined,
      })
      const events = []
      ctx.on('session/event', (session, event) => {
        if (String(session.id) === id && ['tool/call', 'tool/result', 'turn/end'].includes(event.type)) events.push(event)
      })
      handle.agent.model.select({ provider: 'e0mock-resume', model: 'e0-model' })
      handle.agent.followup({ id: 'resume-probe-msg-' + Date.now(), role: 'user', content: [{ type: 'text', text: 'write resume-probe.txt' }], source: { kind: 'user' } })
      await new Promise(r => setTimeout(r, 2500))
      out.toolCalls = events.filter(e => e.type === 'tool/call').map(e => e.data.name)
      out.toolResults = events.filter(e => e.type === 'tool/result').map(e => ({
        isError: e.data.message?.isError ?? false,
        text: (e.data.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 160),
      }))
      out.turnEnd = events.filter(e => e.type === 'turn/end').map(e => e.data.reason)
      out.llmCalls = calls
      out.firstRequestTools = firstTools.value
      out.firstRequestToolCount = (firstTools.value ?? []).length
      out.firstRequestHasBash = (firstTools.value ?? []).includes('bash')
      await handle.dispose()
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync(`/tmp/e0-dsh/resume-tools-${mode}.json`, JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
