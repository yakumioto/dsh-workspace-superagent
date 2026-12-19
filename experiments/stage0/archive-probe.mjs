import { writeFileSync } from 'node:fs'
export const name = 'e0-archive-probe'
export const inject = ['workspaceRegistry', 'sessions', 'sessionController', 'agents']
export function apply(ctx) {
  setTimeout(async () => {
    const phase = process.env.E0_ARCHIVE_PHASE
    const id = process.env.E0_ARCHIVE_ID
    const out = { at: new Date().toISOString(), phase, id }
    try {
      if (phase === 'archive') await ctx.workspaceRegistry.archiveSession(id)
      out.archived = ctx.workspaceRegistry.archivedSessionIds.map(String)
      out.live = ctx.sessions.get(id) !== undefined
      try {
        const st = await ctx.sessionController.state({ sessionId: id }, new AbortController().signal)
        out.state = { active: st.active, running: st.running }
      } catch (e) { out.stateError = String(e?.message ?? e) }
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync(`/tmp/e0-dsh/archive-result-${phase}.json`, JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
