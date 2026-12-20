import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/core/runner.js'

function memoryDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k),
      entries: () => m.entries(),
      keys: () => m.keys(),
      get size() { return m.size },
      async put(k, v) { m.set(k, v) },
      async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table }
}

const binding = {
  workspaceId: 'w1', workspacePath: '/tmp/w1',
  project: { forge: 'github', host: 'github.com', repository: 'o/r' },
  policy: { baseBranch: 'main', agentPreset: 'standard', retryLimit: 3 },
}

function fakeCtx(presetCalls = []) {
  const listeners = new Map()
  return {
    presetCalls,
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
      return () => listeners.get(type)?.delete(fn)
    },
    emit(type, ...args) { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) },
    get(name) {
      if (name !== 'permissionPresets') return undefined
      return { set: (session, preset) => { presetCalls.push({ session, preset }) } }
    },
  }
}

/** Drives one execute() with a fake host and records the worker session setup. */
async function runOnce({ run, ticket }) {
  const { createRepo } = await import('../lib/store/repo.js')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  await repo.tickets.put(ticket.ticketId, ticket)
  await repo.runs.put(run.runId, run)

  const appended = []
  const presetCalls = []
  const ctx = fakeCtx(presetCalls)
  const session = { id: '', append: (type, data) => appended.push({ type, data }) }
  let restricted = null
  const handle = { agent: { id: '', cancel() {} }, dispose: async () => {} }
  const host = {
    async createWorker(options) {
      session.id = options.sessionId
      handle.agent.id = options.sessionId
      await options.setup(
        { tools: { restrict: filter => { restricted = filter } }, on: () => {} },
        { session },
      )
      return handle
    },
    deliver(agent, prompt) {
      deliveredPrompt = prompt
      ctx.emit('session/event', { id: session.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    },
  }
  let deliveredPrompt = ''
  const worktrees = {
    async ensure() { return { path: '/tmp/w1/.worktrees/issue-1', worktreeId: 'w1|agent/issue-1', baseCommit: 'base' } },
    async ensureReview() { return { path: '/tmp/w1/.worktrees/pr-1', worktreeId: 'w1|pr-1', baseCommit: 'head' } },
    async retain() {},
  }
  const runner = createRunner({ ctx, repo, host, worktrees, forge: {}, run: async () => ({ code: 1, stdout: '', stderr: '' }) })
  const status = await runner.execute(run.runId)
  return { status, appended, presetCalls, restricted, prompt: deliveredPrompt }
}

test('work Run pins the new Worker session to danger-full-access, not workspace-write', async () => {
  const { status, appended, presetCalls, restricted } = await runOnce({
    run: {
      runId: 'run-1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|1',
      status: 'queued', purpose: 'work', branch: 'agent/issue-1', startedAt: 't',
    },
    ticket: {
      ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1,
      repository: 'o/r', state: 'pending', title: 'Fix', labels: [], links: [],
    },
  })
  assert.equal(status, 'unverified')
  const sandbox = appended.find(e => e.type === 'sandbox/mode')
  assert.equal(sandbox?.data?.mode, 'danger-full-access')
  assert.ok(presetCalls.some(c => c.preset === 'danger-full-access'))
  // approval stays never; the worker must not block on approvals
  assert.equal(appended.find(e => e.type === 'approval/policy')?.data?.policy, 'never')
  assert.equal(restricted, null)
})

test('review Run also runs with full access and no tool restriction', async () => {
  const { appended, presetCalls, restricted } = await runOnce({
    run: {
      runId: 'run-2', workspaceId: 'w1', ticketId: 'w1|o/r|pr|9',
      status: 'queued', purpose: 'review', reviewedHead: 'head', startedAt: 't',
    },
    ticket: {
      ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9,
      repository: 'o/r', state: 'tracking', title: 'PR', labels: [], links: [],
      headSha: 'head', headRef: 'eve/fix', source: { kind: 'external' },
    },
  })
  assert.equal(appended.find(e => e.type === 'sandbox/mode')?.data?.mode, 'danger-full-access')
  assert.ok(presetCalls.some(c => c.preset === 'danger-full-access'))
  assert.ok(!presetCalls.some(c => c.preset === 'read-only'))
  assert.equal(restricted, null)
})
