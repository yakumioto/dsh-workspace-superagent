import { writeFileSync } from 'node:fs'
export const name = 'e0-resume-probe'
export const inject = ['sessions', 'sessionController', 'agents', 'llm', 'sessionQuery']
export function apply(ctx) {
  setTimeout(async () => {
    const id = process.env.E0_RESUME_ID
    const out = { at: new Date().toISOString(), id }
    try {
      const h = await ctx.agents.resume({ resumeSessionId: id })
      out.resumed = true
      out.agentId = String(h.agent.id)
      out.wd = ctx.get('workingDirectory')?.get(h.agent.session) ?? null
      out.headerCwd = h.agent.session.header.cwd
      out.historyAssistant = h.agent.session.deriveMessages().filter(m => m.role === 'assistant').length
      out.historyTool = h.agent.session.deriveMessages().filter(m => m.role === 'tool').length
      out.agentPreset = ctx.get('agentPresets')?.presetForSession(h.agent.session) ?? null
      await h.dispose()
      out.disposedAfter = ctx.agents.get(id) === undefined
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/resume-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
