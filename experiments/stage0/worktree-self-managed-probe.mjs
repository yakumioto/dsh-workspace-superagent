// Design §5.2 RunRunner step 2: plugin-managed worktree via `git worktree add .worktrees/<slug>`
// through ctx.subprocess, then Worker moved in with workingDirectory.set, then
// sandboxed `git add`/`git commit` (linked worktree writes into the shared common dir).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
export const name = 'e0-worktree-self'
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm', 'workingDirectory', 'subprocess', 'fs']
export function apply(ctx) {
  const adapter = {
    providerInfo: (p) => ({ id: p, name: 'e0mock' }),
    providerRetryPolicy: () => undefined,
    listModels: async (p) => [{ provider: p, id: 'e0-model', name: 'e0-model' }],
    resolveModel: async (p, m) => ({ provider: p, id: m, name: m }),
    prepareCall: async (p, m) => ({ model: { provider: p, id: m, name: m }, stream: (o) => adapter.stream(o) }),
    async *stream(options) {
      const msgs = options.messages ?? []
      const last = msgs[msgs.length - 1]
      const text = JSON.stringify(last?.content ?? [])
      if (last?.role === 'tool' || text.includes('say done')) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const args = JSON.stringify({
        command: [
          'set -e',
          'pwd',
          'git rev-parse --abbrev-ref HEAD',
          'echo changed >> self-created.txt',
          'git add self-created.txt',
          'git -c user.email=e0@example.invalid -c user.name=e0 commit -m "e0 self-managed worktree commit"',
          'git log --oneline -1',
        ].join(' && '),
        description: 'Commit a file in the plugin-created worktree',
      })
      const id = 'wt-call-' + Date.now()
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  ctx.llm.registerAdapter(['e0mock'], adapter)

  async function run(cwd, argv) {
    const h = ctx.subprocess.spawn({
      argv, cwd, stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } }, graceMs: 2000,
    })
    const out = await h.done
    const read = (r) => r ? r.readFrom(0)?.text ?? '' : ''
    return { exitCode: out.exitCode, stdout: read(h.collected.stdout), stderr: read(h.collected.stderr) }
  }

  setTimeout(async () => {
    const out = { at: new Date().toISOString() }
    try {
      const main = '/tmp/e0-work/main'
      const slug = 'issue-1'
      const wt = `${main}/.worktrees/${slug}`
      const branch = 'agent/issue-1'
      // create the worktree and exclude .worktrees via .git/info/exclude
      if (!existsSync(wt)) {
        out.worktreeAdd = await run(main, ['git', 'worktree', 'add', `.worktrees/${slug}`, '-b', branch, 'HEAD'])
      } else out.worktreeAdd = { skipped: true }
      out.excludeAdd = await run(main, ['git', 'config', '--worktree', '--add', 'core.excludesFile', '.gitignore'])
      out.worktreeList = await run(main, ['git', 'worktree', 'list'])
      const excludePath = `${main}/.git/info/exclude`
      const excludeBefore = readFileSync(excludePath, 'utf8')
      if (!excludeBefore.includes('.worktrees/')) writeFileSync(excludePath, excludeBefore + (excludeBefore.endsWith('\n') ? '' : '\n') + '.worktrees/\n')
      out.mainStatusAfterWorktree = await run(main, ['git', 'status', '--short'])

      const ws = await ctx.workspaceRegistry.create(main)
      const created = await ctx.sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
      const res = await ctx.sessionController.resolveAgent(created.sessionId)
      const agent = res.agent
      agent.model.select({ provider: 'e0mock', model: 'e0-model' })
      await ctx.workingDirectory.set(agent, wt)
      out.wd = ctx.workingDirectory.get(agent.session)
      out.sandbox = { mode: ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode, root: ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).workspaceRoot }
      const events = []
      ctx.on('session/event', (s, e) => { if (String(s.id) === created.sessionId && ['tool/call', 'tool/result', 'turn/end'].includes(e.type)) events.push(e) })
      const end = new Promise((resolve) => { ctx.on('session/event', (s, e) => { if (String(s.id) === created.sessionId && e.type === 'turn/end') resolve(e.data.reason) }) })
      await ctx.sessionController.prompt({ requestId: 'wt-' + Date.now(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text: 'commit in worktree' }] }, new AbortController().signal)
      out.turnEnd = await end
      const tr = events.find(e => e.type === 'tool/result')
      out.toolResult = tr ? { isError: tr.data.message?.isError ?? false, text: (tr.data.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 600) } : null
      out.worktreeCommit = await run(wt, ['git', 'log', '--oneline', '-1'])
      out.mainCommit = await run(main, ['git', 'log', '--oneline', '-1'])
      out.mainStatusFinal = await run(main, ['git', 'status', '--short'])
      await ctx.agents.get(created.sessionId)?.cancel({ kind: 'user' })
    } catch (e) { out.error = String(e?.stack ?? e) }
    writeFileSync('/tmp/e0-dsh/worktree-self-managed-result.json', JSON.stringify(out, null, 1))
    setTimeout(() => process.exit(0), 200)
  }, 1500)
}
