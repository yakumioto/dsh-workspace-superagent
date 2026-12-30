import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { defaultApiUrl } from '../lib/config.js'
import { normalizeHost } from '../lib/util/host.js'
import { createForgeRegistry } from '../lib/forge/index.js'

test('normalizeHost accepts bare hosts, schemes, ports, trailing slashes and subpaths', () => {
  assert.equal(normalizeHost('git.example.com'), 'git.example.com')
  assert.equal(normalizeHost('  git.example.com/  '), 'git.example.com')
  assert.equal(normalizeHost('http://10.190.128.13/'), 'http://10.190.128.13')
  assert.equal(normalizeHost('https://x/'), 'https://x')
  assert.equal(normalizeHost('git.example.com:8080'), 'git.example.com:8080')
  assert.equal(normalizeHost('http://git.example.com:8080/gitlab/'), 'http://git.example.com:8080/gitlab')
  assert.equal(normalizeHost(''), '')
})

test('normalizeHost rejects hosts that are not a plain http(s) host with an optional path', () => {
  for (const value of ['ftp://x', 'http://', 'git example.com', 'x:abc', 'http://x?y=1', 'http://user@x',
    'http:/x', 'ftp:/x', '//x/y', 'http://x/a b']) {
    assert.equal(normalizeHost(value), null, JSON.stringify(value))
  }
})

test('defaultApiUrl derives the API URL from a bare or scheme-bearing host', () => {
  const cases = [
    ['gitlab', 'git.example.com', 'https://git.example.com/api/v4'],
    ['gitlab', 'http://10.190.128.13/', 'http://10.190.128.13/api/v4'],
    ['gitlab', 'https://x/', 'https://x/api/v4'],
    ['gitlab', 'git.example.com:8080', 'https://git.example.com:8080/api/v4'],
    ['gitlab', 'http://x/sub', 'http://x/sub/api/v4'],
    ['gitlab', 'http://x/gitlab/', 'http://x/gitlab/api/v4'],
    ['gitea', 'http://x/', 'http://x/api/v1'],
    ['gitee', 'https://gitee.com/', 'https://gitee.com/api/v5'],
    ['github', 'github.com', ''],
    ['gitlab', 'ftp://x', ''],
    ['gitlab', 'http:/x', ''],
    ['gitlab', '//x/y', ''],
    ['constructor', 'x', ''],
  ]
  for (const [forge, host, expected] of cases) {
    assert.equal(defaultApiUrl(forge, host), expected, `${forge} ${host}`)
  }
})

test('forge registry uses the host-derived GitLab base URL and lets an explicit apiUrl override it', async () => {
  const urls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ username: 'bot' }) }
  }
  try {
    const forgeFor = createForgeRegistry(async () => ({ code: 1, stdout: '', stderr: '' }), async () => 'tok')
    const derived = forgeFor({ project: { forge: 'gitlab', host: 'http://10.190.128.13/', repository: 'g/p' } })
    await derived.whoami()
    assert.equal(urls[0], 'http://10.190.128.13/api/v4/user')

    const overridden = forgeFor({
      project: { forge: 'gitlab', host: 'http://10.190.128.13/', apiUrl: 'https://proxy.example/gitlab/api/v4', repository: 'g/p' },
    })
    await overridden.whoami()
    assert.equal(urls[1], 'https://proxy.example/gitlab/api/v4/user')
  } finally {
    globalThis.fetch = originalFetch
  }
})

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
  return { name: 'test', table, close: async () => {} }
}

test('service normalizes a host with a scheme when it creates the project binding', async () => {
  const { createService } = await import('../lib/core/service.js')
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => memoryDomain() },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'g/p', forge: 'gitlab', host: 'http://10.190.128.13/' }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const project = service.repo.bindingOf('w1').project
  assert.equal(project.host, 'http://10.190.128.13')
  assert.equal(project.apiUrl, undefined)
})

test('the browser copy in src/client/utils.js normalizes hosts exactly like lib/util/host.js', () => {
  const source = readFileSync(new URL('../src/client/utils.js', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('// BEGIN host helpers'), source.indexOf('// END host helpers')).replace(/^export /gm, '')
  assert.ok(block.length > 0, 'src/client/utils.js holds the marked host helper block')
  const exported = new Function(`${block}\nreturn { normalizeHost }`)()
  for (const value of [
    'git.example.com', 'http://10.190.128.13/', 'https://x/', 'git.example.com:8080',
    'http://git.example.com:8080/gitlab/', 'http://x/sub', '', '  ', 'ftp://x', 'http://',
    'git example.com', 'x:abc', 'http://x?y=1', 'http://user@x', 'http:/x', 'ftp:/x', '//x/y', 'http://x/a b', null,
  ]) {
    assert.equal(exported.normalizeHost(value), normalizeHost(value), JSON.stringify(value))
  }
})
