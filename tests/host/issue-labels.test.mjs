import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createService, ISSUE_KIND_LABEL } from '../../src/host/core/service.ts'

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

function memoryDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), get size() { return m.size },
      async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table }
}

// Minimal fake gh: issue search returns nothing, create returns #N, label
// writes echo the payload. Calls are recorded for assertions.
function fakeSubprocess(calls) {
  let created = 0
  return {
    spawn({ argv }) {
      calls.push(argv)
      const command = argv.join(' ')
      let out = ''
      if (command.includes('api user')) out = JSON.stringify({ login: 'bot' })
      if (command.includes('issue list')) out = '[]'
      else if (command.includes('api repos/o/r/issues -X POST')) {
        created += 1
        out = JSON.stringify({ number: created, html_url: `https://x.test/o/r/issues/${created}` })
      } else if (command.includes('/labels')) out = '[]'
      const handle = {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: out }) }, stderr: { readFrom: () => ({ text: '' }) } },
      }
      return handle
    },
  }
}

async function makeService() {
  const calls = []
  const domain = memoryDomain()
  const created = []
  const live = new Map()
  const listeners = new Map()
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  let minted = 0
  const services = {
    agents: {
      get: id => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        const id = sessionId ?? `session-${++minted}`
        const agent = { id, session: { id }, model: { select() {} }, followup: () => {}, cancel() {} }
        live.set(id, agent)
        created.push(agent)
        return {
          agent,
          dispose: async () => { live.delete(id); emit('session/disposed', agent.session) },
        }
      },
      resume: async ({ resumeSessionId }) => {
        const agent = { id: resumeSessionId, session: { id: resumeSessionId }, model: { select() {} }, followup: () => {}, cancel() {} }
        live.set(resumeSessionId, agent)
        created.push(agent)
        return {
          agent,
          dispose: async () => { live.delete(resumeSessionId); emit('session/disposed', agent.session) },
        }
      },
    },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    workingDirectory: { get: () => undefined, set: async () => {} },
    agentPresets: { list: async () => [], mount: async () => {} },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
  }
  const ctx = {
    ...services,
    get(name) { return name === 'subprocess' ? fakeSubprocess(calls) : services[name] },
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    logger: { info() {} },
    storageDomain: { open: async () => domain },
  }
  const adapter = { platform: 'dingtalk', async send() { return { messageId: 'm' } }, status: () => 'running' }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
    }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map([['dingtalk', adapter]]) })
  await service.syncBindings()
  await service.repo.grants.put('grant:u1', {
    grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', createdAt: new Date().toISOString(),
  })
  await service.handleInbound({
    key: 'm1', platform: 'dingtalk', botId: 'b1',
    conversation: { id: 'dm-c1', type: 'dm' },
    sender: { platformUserId: 'u1' },
    text: 'hi', replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(),
  })
  assert.equal(created.length, 1)
  return { service, calls, sessionId: created[0].id }
}

const labelCalls = calls => calls
  .filter(argv => argv.join(' ').includes('/issues/') && argv.join(' ').includes('/labels'))

test('superagent_create_issue labels a feature Issue enhancement and a bug Issue bug', async () => {
  const { service, calls, sessionId } = await makeService()
  const exec = { agent: { id: sessionId } }
  assert.equal(service.workspaceOfSession(sessionId)?.inboundKey, 'dingtalk|b1|m1')
  const feature = await service.tool.createIssue({ kind: 'feature', title: '支持折叠', body: '目标' }, exec)
  const bug = await service.tool.createIssue({ kind: 'bug', title: '点击失效', body: '复现步骤' }, exec)
  assert.equal(feature.number, 1)
  assert.equal(bug.number, 2)
  const created = service.repo.allCalls().filter(call => call.toolName === 'superagent_create_issue')
  assert.equal(created.length, 2)
  assert.ok(created.every(call => call.inboundKey === 'dingtalk|b1|m1'))
  assert.deepEqual(labelCalls(calls), [
    ['gh', 'api', 'repos/o/r/issues/1/labels', '-X', 'POST', '-f', 'labels[]=enhancement'],
    ['gh', 'api', 'repos/o/r/issues/2/labels', '-X', 'POST', '-f', 'labels[]=bug'],
  ])
  // The label is applied after creation so the ForgePort's per-platform
  // create-missing-label path (GitHub create-then-retry, Gitea create label)
  // is reused, and Gitea's id-only create labels option is never sent names.
  assert.equal(calls.some(argv => argv.join(' ').includes('issues -X POST') && argv.some(arg => arg.startsWith('labels[]='))), false)
})

test('repository issue templates exist for feature requests and bug reports with matching labels', () => {
  const feature = readFileSync(join(root, '.github/ISSUE_TEMPLATE/feature_request.md'), 'utf8')
  const bug = readFileSync(join(root, '.github/ISSUE_TEMPLATE/bug_report.md'), 'utf8')
  assert.match(feature, /^---\n[\s\S]*\nlabels: enhancement\n[\s\S]*\n---\n/)
  assert.match(feature, /## 验收标准/)
  assert.match(bug, /^---\n[\s\S]*\nlabels: bug\n[\s\S]*\n---\n/)
  assert.match(bug, /## 复现步骤/)
  // Same mapping the plugin uses when an IM-triggered Session creates an Issue.
  assert.deepEqual(ISSUE_KIND_LABEL, { feature: 'enhancement', bug: 'bug' })
})
