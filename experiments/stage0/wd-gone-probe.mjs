// Design §9-7 / host research §9-7: what happens when the session's working
// directory disappears? Does workingDirectory.ensure() fall back to the header
// cwd (the original project) and append an event?
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
export const name = 'e0-wd-gone'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm', 'workingDirectory']
export function apply(ctx) {
  setTimeout(async () => {
    const out = { at: new Date().toISOString() }
    try {
      const dir = '/tmp/e0-work/gone-dir'
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
      const ws = await ctx.workspaceRegistry.create('/tmp/e0-work/main')
      const created = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
      const res = await ctx.sessionController.resolveAgent(created.sessionId)
      const agent = res.agent
      await ctx.workingDirectory.set(agent, dir)
      out.wdBefore = ctx.workingDirectory.get(agent.session)
      const before = agent.session.snapshotEvents()
      out.eventsBefore = before.length
      rmSync(dir, { recursive: true, force: true })
      out.dirExistsAfterRm = false
      try {
        out.afterEnsure = await ctx.workingDirectory.ensure(agent)
      } catch (e) { out.ensureError = String(e?.message ?? e) }
      out.wdAfter = ctx.workingDirectory.get(agent.session)
      const after = agent.session.snapshotEvents()
      out.eventsAfter = after.length
      out.newEvents = after.slice(before.length).map(e => ({ type: e.type, data: JSON.stringify(e.data).slice(0, 200) }))
      await ctx.agents.get(created.sessionId)?.cancel({ kind: 'user' })
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/wd-gone-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
