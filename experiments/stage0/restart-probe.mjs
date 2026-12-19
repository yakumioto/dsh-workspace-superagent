import { writeFileSync } from 'node:fs'
export const name = 'e0-restart-probe'
export const inject = ['sessions', 'sessionController', 'agents', 'llm', 'sessionQuery']
export function apply(ctx) {
  setTimeout(async () => {
    const ids = JSON.parse(process.env.E0_RESTART_IDS ?? '{}')
    const out = { at: new Date().toISOString(), agentsLive: ctx.agents.list().length, sessionsLive: ctx.sessions.list().length, checks: {} }
    for (const [label, id] of Object.entries(ids)) {
      const c = { id }
      c.agentsGet = ctx.agents.get(id) === undefined ? null : 'present'
      c.sessionsGet = ctx.sessions.get(id) === undefined ? null : 'present'
      try {
        const st = await ctx.sessionController.state({ sessionId: id }, new AbortController().signal)
        c.state = { active: st.active, running: st.running, cursor: st.cursor }
      } catch (e) { c.stateError = String(e) }
      try {
        const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId: id }, maxMessages: 5 }, new AbortController().signal)
        c.eventsRecords = page.records?.length ?? null
      } catch (e) { c.eventsError = String(e?.message ?? e) }
      try {
        using obs = await ctx.sessionQuery.observeSession(id)
        c.observe = { kind: obs.kind ?? null, source: obs.source ?? null, cursor: obs.cursor ?? null, cwd: obs.header?.cwd ?? null }
      } catch (e) { c.observeError = String(e?.message ?? e) }
      out.checks[label] = c
    }
    let list = null
    try {
      const rows = await ctx.sessionController.list({}, new AbortController().signal)
      list = rows.items.map(i => ({ id: String(i.sessionId).slice(-8), running: i.running ?? null }))
    } catch (e) { list = 'ERR ' + String(e?.message ?? e) }
    out.listLast8 = list
    writeFileSync('/tmp/e0-dsh/restart-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
