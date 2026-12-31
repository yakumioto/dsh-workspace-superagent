import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcpServer, connect as netConnect } from 'node:net'
import { createGiteaForge } from '../../src/host/forge/gitea.ts'
import { createGitlabForge } from '../../src/host/forge/gitlab.ts'
import { createGithubForge } from '../../src/host/forge/github.ts'
import { createForgeRegistry } from '../../src/host/forge/index.ts'
import { withProxyRun } from '../../src/host/util/proxy.ts'

function recorder() {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ login: 'bot', username: 'bot' }),
    }
  }
  return { fetchImpl, calls }
}

test('workspace proxy: REST forges pass the proxy dispatcher and bypass noProxy hosts', async () => {
  const { fetchImpl, calls } = recorder()
  const proxied = createGitlabForge({
    baseUrl: 'http://gitlab.example/api/v4', token: async () => 't', fetchImpl,
    proxy: { url: 'socks5://127.0.0.1:1080', noProxy: 'direct.example' },
  })
  assert.equal(await proxied.whoami(), 'bot')
  assert.ok(calls[0].init.dispatcher, 'socks5 proxy dispatcher is attached')

  const direct = createGiteaForge({
    baseUrl: 'http://direct.example/api/v1', token: async () => 't', fetchImpl,
    proxy: { url: 'http://127.0.0.1:7890', noProxy: 'direct.example' },
  })
  assert.equal(await direct.whoami(), 'bot')
  assert.equal(calls[1].init.dispatcher, undefined, 'noProxy host stays direct')

  const unconfigured = createGiteaForge({ baseUrl: 'http://gitea.example/api/v1', token: async () => 't', fetchImpl })
  assert.equal(await unconfigured.whoami(), 'bot')
  assert.equal(calls[2].init.dispatcher, undefined, 'no proxy leaves the fetch call unchanged')
})

test('workspace proxy: a GitLab request actually traverses an HTTP proxy', async () => {
  const seen = []
  const proxy = createServer((request, response) => {
    seen.push(request.url)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ username: 'proxied-bot' }))
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = proxy.address()
    const forge = createGitlabForge({
      baseUrl: 'http://gitlab.example/api/v4', token: async () => 't',
      proxy: `http://127.0.0.1:${port}`,
    })
    assert.equal(await forge.whoami(), 'proxied-bot')
    assert.equal(seen[0], 'http://gitlab.example/api/v4/user')
  } finally {
    await new Promise(resolve => proxy.close(resolve))
  }
})

test('workspace proxy: the GitHub forge injects the proxy environment into gh commands', async () => {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv, env: options.env })
    return { code: 0, stdout: '{"login":"bot"}', stderr: '' }
  }
  const forge = createGithubForge(run, { proxy: 'http://127.0.0.1:7890' })
  assert.equal(await forge.whoami(), 'bot')
  assert.equal(calls[0].env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(calls[0].env.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(calls[0].env.ALL_PROXY, 'http://127.0.0.1:7890')

  const plainCalls = []
  const plain = createGithubForge(async (argv, options = {}) => {
    plainCalls.push(options.env)
    return { code: 0, stdout: '{"login":"bot"}', stderr: '' }
  })
  assert.equal(await plain.whoami(), 'bot')
  assert.equal(plainCalls[0], undefined)
})

test('workspace proxy: one workspace proxy never leaks into another binding', async () => {
  const runs = []
  const run = async (argv, options = {}) => {
    runs.push({ argv, env: options.env })
    return { code: 0, stdout: '{"login":"bot"}', stderr: '' }
  }
  const forgeFor = createForgeRegistry(run, async () => undefined)
  const proxied = {
    project: { forge: 'github', host: 'github.com', repository: 'o/r' },
    policy: { proxy: { url: 'http://127.0.0.1:7890' } },
  }
  const plain = {
    project: { forge: 'github', host: 'github.com', repository: 'o/r' },
    policy: {},
  }
  assert.notEqual(forgeFor(proxied), forgeFor(plain), 'different proxy configurations use different forges')
  await forgeFor(proxied).whoami()
  await forgeFor(plain).whoami()
  assert.equal(runs[0].env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(runs[1].env, undefined)
})

test('workspace proxy: a failed proxied command gets a readable hint without credentials', async () => {
  const run = async () => ({ code: 1, stdout: '', stderr: 'fatal: unable to access\n' })
  const proxied = withProxyRun(run, 'http://alice:s3cret@127.0.0.1:7890')
  const result = await proxied(['git', 'push'], { cwd: '/repo' })
  assert.match(result.stderr, /fatal: unable to access/)
  assert.match(result.stderr, /workspace proxy http:\/\/127\.0\.0\.1:7890/)
  assert.equal(result.stderr.includes('s3cret'), false)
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
  return { name: 'test', table }
}

test('workspace proxy: a config row lands on the binding and poll subprocesses use it', async () => {
  const { createService } = await import('../../src/host/core/service.ts')
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'subprocess') return undefined
      return {
        spawn({ argv, env }) {
          calls.push({ argv, env })
          const text = argv.join(' ').includes('issues?') ? '[]' : '{}'
          return {
            done: Promise.resolve({ exitCode: 0 }),
            collected: { stdout: { readFrom: () => ({ text }) }, stderr: { readFrom: () => ({ text: '' }) } },
          }
        },
      }
    },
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
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', proxy: 'socks5://127.0.0.1:1080' }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  assert.deepEqual(service.repo.bindingOf('w1').policy.proxy, { url: 'socks5://127.0.0.1:1080' })
  await service.poller.poll()
  assert.ok(calls.length > 0)
  assert.equal(calls[0].env.HTTPS_PROXY, 'socks5://127.0.0.1:1080')
})


function socks5Proxy(onConnect) {
  return createTcpServer(socket => {
    let buffer = Buffer.alloc(0)
    let stage = 'greeting'
    let upstream
    socket.on('error', () => {})
    socket.on('data', chunk => {
      if (stage === 'piping') return
      buffer = Buffer.concat([buffer, chunk])
      if (stage === 'greeting') {
        if (buffer.length < 2) return
        const methods = buffer[1]
        if (buffer.length < 2 + methods) return
        socket.write(Buffer.from([5, 0]))
        buffer = buffer.subarray(2 + methods)
        stage = 'request'
      }
      if (stage !== 'request') return
      if (buffer.length < 5) return
      const atyp = buffer[3]
      let host
      let headerLen
      if (atyp === 1) {
        if (buffer.length < 10) return
        host = [...buffer.subarray(4, 8)].join('.')
        headerLen = 10
      } else if (atyp === 3) {
        const len = buffer[4]
        if (buffer.length < 5 + len + 2) return
        host = buffer.subarray(5, 5 + len).toString()
        headerLen = 5 + len + 2
      } else {
        socket.destroy()
        return
      }
      const port = buffer.readUInt16BE(headerLen - 2)
      const rest = buffer.subarray(headerLen)
      stage = 'piping'
      onConnect({ host, port })
      upstream = netConnect(port, host)
      upstream.on('connect', () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        if (rest.length > 0) upstream.write(rest)
        socket.pipe(upstream).pipe(socket)
      })
      upstream.on('error', () => socket.destroy())
    })
  })
}

test('workspace proxy: a GitLab request traverses a SOCKS5 proxy', async () => {
  const targetSeen = []
  const target = createServer((request, response) => {
    targetSeen.push(request.url)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ username: 'socks-bot' }))
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  const socksSeen = []
  const socks = socks5Proxy(connection => socksSeen.push(connection))
  await new Promise(resolve => socks.listen(0, '127.0.0.1', resolve))
  try {
    const targetPort = target.address().port
    const socksPort = socks.address().port
    const forge = createGitlabForge({
      baseUrl: `http://127.0.0.1:${targetPort}/api/v4`, token: async () => 't',
      proxy: `socks5://127.0.0.1:${socksPort}`,
    })
    assert.equal(await forge.whoami(), 'socks-bot')
    assert.equal(socksSeen[0].port, targetPort)
    assert.equal(targetSeen[0], '/api/v4/user')
  } finally {
    await new Promise(resolve => socks.close(resolve))
    await new Promise(resolve => target.close(resolve))
  }
})

test('workspace proxy: an HTTPS target is tunnelled through the HTTP proxy', async () => {
  const connects = []
  const proxy = createServer()
  proxy.on('connect', (request, socket) => {
    connects.push(request.url)
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    socket.end()
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = proxy.address()
    const forge = createGitlabForge({
      baseUrl: 'https://gitlab.example/api/v4', token: async () => 't',
      proxy: `http://127.0.0.1:${port}`,
    })
    await assert.rejects(() => forge.whoami(), /workspace proxy/)
    assert.equal(connects[0], 'gitlab.example:443')
  } finally {
    await new Promise(resolve => proxy.close(resolve))
  }
})

test('workspace proxy: subprocess env carries noProxy and only network failures get the hint', async () => {
  const envs = []
  const run = async (argv, options = {}) => {
    envs.push(options.env)
    return { code: 1, stdout: '', stderr: 'fatal: ambiguous argument HEAD' }
  }
  const proxied = withProxyRun(run, { url: 'http://127.0.0.1:7890', noProxy: 'localhost,.internal' })
  const result = await proxied(['git', 'rev-parse', 'HEAD'], { cwd: '/repo' })
  assert.equal(envs[0].NO_PROXY, 'localhost,.internal')
  assert.equal(envs[0].no_proxy, 'localhost,.internal')
  assert.equal(result.stderr, 'fatal: ambiguous argument HEAD', 'a local failure gets no proxy hint')
})
