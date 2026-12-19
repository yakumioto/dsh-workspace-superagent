// 重启后经 sessionController.resolveAgent 恢复会话，检查 workingDirectory 与预设是否重挂。
import { writeFileSync } from 'node:fs'
export const name = 'e0-resolve-probe'
export const inject = ['sessions', 'sessionController', 'agents', 'llm']
export function apply(ctx) {
  setTimeout(async () => {
    const id = process.env.E0_RESUME_ID
    const out = { at: new Date().toISOString(), id }
    try {
      const res = await ctx.sessionController.resolveAgent(id)
      out.hasError = 'error' in res
      if ('error' in res) out.error = JSON.stringify(res.error).slice(0, 500)
      else {
        out.agentId = String(res.agent.id)
        out.wd = ctx.get('workingDirectory')?.get(res.agent.session) ?? null
        out.preset = ctx.get('agentPresets')?.presetForSession(res.agent.session) ?? null
        out.agentPresetComposed = ctx.get('agentPresets')?.composedPreset(res.agent.ctx) ?? null
      }
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/resolve-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
