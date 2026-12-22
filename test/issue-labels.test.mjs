import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createService, ISSUE_KIND_LABEL } from '../lib/core/service.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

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
  const ctx = {
    get(name) { return name === 'subprocess' ? fakeSubprocess(calls) : undefined },
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  await service.repo.bindings.put('w1', { ...binding, mainSessionId: 'main-1' })
  return { service, calls }
}

const labelCalls = calls => calls
  .filter(argv => argv.join(' ').includes('/issues/') && argv.join(' ').includes('/labels'))

test('superagent_create_issue labels a feature Issue enhancement and a bug Issue bug', async () => {
  const { service, calls } = await makeService()
  const exec = { agent: { id: 'main-1' } }
  const feature = await service.tool.createIssue({ kind: 'feature', title: '支持折叠', body: '目标' }, exec)
  const bug = await service.tool.createIssue({ kind: 'bug', title: '点击失效', body: '复现步骤' }, exec)
  assert.equal(feature.number, 1)
  assert.equal(bug.number, 2)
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
  // Same mapping the plugin uses when the Main Session creates an Issue.
  assert.deepEqual(ISSUE_KIND_LABEL, { feature: 'enhancement', bug: 'bug' })
})
