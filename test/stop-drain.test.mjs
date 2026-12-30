// Stopping the plugin must never let a background poll reject into the
// process: the host registers `unhandledRejection → exit(1)`, so one escaping
// rejection during a configuration-save reload kills the whole DSH process
// (issue #217). These tests cover the drain order (wait for an in-flight round,
// then close the storage domain) and the failure path of that round.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createEventPoller } from '../lib/core/poller.js'
import { createReadinessWatcher } from '../lib/core/processed.js'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'

const binding = {
  workspaceId: 'w1', workspacePath: '/tmp/w1', enabled: true, createdAt: 't',
  project: { forge: 'github', host: 'github.com', repository: 'o/r' },
  policy: { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 },
}

/**
 * The test storage domain: memory tables plus a `closed` flag that, like
 * `dsh-storage-domain`, makes every read throw once the domain is closed. That
 * is the exact failure of the production stack trace (`KvTableImpl.get` →
 * `DomainError: domain 'workspace_superagent' is closed`).
 */
function memoryDomain() {
  const tables = new Map()
  const domain = {
    name: 'test',
    closed: false,
    accesses: [],
    afterClose: [],
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map())
      const records = tables.get(name)
      const guard = operation => {
        if (domain.closed) {
          domain.afterClose.push(`${operation}:${name}`)
          const error = new Error("domain 'workspace_superagent' is closed")
          error.code = 'closed'
          throw error
        }
        domain.accesses.push(`${operation}:${name}`)
      }
      return {
        get: k => { guard('get'); return records.get(k) },
        entries: () => { guard('entries'); return records.entries() },
        keys: () => { guard('keys'); return records.keys() },
        get size() { guard('size'); return records.size },
        async put(k, v) { guard('put'); records.set(k, v) },
        async delete(k) { guard('delete'); return records.delete(k) },
      }
    },
    async close() { domain.closed = true },
  }
  return domain
}

async function fakeRepo(initial = {}) {
  const domain = memoryDomain()
  const repo = createRepo(domain)
  await repo.bindings.put(binding.workspaceId, binding)
  for (const [key, value] of Object.entries(initial.tickets ?? {})) await repo.tickets.put(key, value)
  return { repo, domain }
}

/** Let a poll reach its first awaited store read / platform request. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Collect rejections that escape to the process while the test runs. */
async function whileWatchingRejections(body) {
  const escaped = []
  const listener = error => escaped.push(error)
  process.on('unhandledRejection', listener)
  try {
    await body(escaped)
    // Two turns so a rejection scheduled by the drained work surfaces here.
    await settle()
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    process.off('unhandledRejection', listener)
  }
  return escaped
}

test('poller: stop() waits for the in-flight round instead of rejecting into the process', async () => {
  const { repo } = await fakeRepo()
  const round = deferred()
  const forge = {
    async pollOpenObjects() { return await round.promise },
  }
  const logs = []
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: async () => {}, log: message => logs.push(message),
  })
  const escaped = await whileWatchingRejections(async () => {
    const polling = poller.poll()
    await settle()
    const stopping = poller.stop()
    // The platform request fails while the plugin is stopping (a dropped
    // connection, a cancelled request): the round must still settle cleanly.
    round.reject(new Error('network down while reloading'))
    await polling
    await stopping
  })
  assert.deepEqual(escaped, [])
  assert.equal(repo.poll_state.get('w1'), undefined, 'a round abandoned by stop() records no backoff, so the next start polls immediately')
  assert.match(logs.join('\n'), /poll failed for o\/r while stopping/)
})

test('poller: a failed round whose store is already closed is swallowed, not rethrown', async () => {
  const { repo, domain } = await fakeRepo()
  const round = deferred()
  const forge = {
    async pollOpenObjects() { return await round.promise },
  }
  const logs = []
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: async () => {}, log: message => logs.push(message),
  })
  const escaped = await whileWatchingRejections(async () => {
    const polling = poller.poll()
    await settle()
    // The core production case of issue #217: the storage domain is already
    // closed when the failed round's catch branch tries to read/write the
    // backoff state. That second failure must not escape as a rejection.
    await domain.close()
    round.reject(new Error('boom'))
    await polling
    await poller.stop()
  })
  assert.deepEqual(escaped, [])
  assert.match(logs.join('\n'), /boom/)
})

test('poller: stop() then poll() does not touch the store or the platform again', async () => {
  const { repo, domain } = await fakeRepo()
  let requests = 0
  const forge = {
    async pollOpenObjects() { requests += 1; return { objects: [] } },
  }
  const poller = createEventPoller({ repo, forgeFor: () => forge, ingest: async () => {}, log: () => {} })
  await poller.stop()
  await domain.close()
  const before = domain.accesses.length
  await poller.poll()
  assert.equal(requests, 0, 'a poll after stop reads no platform state')
  assert.equal(domain.accesses.length, before, 'a poll after stop reads no store state')
})

// The production stack trace of issue #217 starts at this very read: the round
// begins after the domain is already closed and `repo.poll_state.get` throws a
// DomainError. The round must abandon silently rather than fall through to the
// platform with empty state, which would derive spurious events or replay a
// baseline against a domain it cannot read.
test('poller: a round whose store read fails while the domain is closed abandons without polling the platform', async () => {
  const { repo, domain } = await fakeRepo()
  let requests = 0
  const forge = {
    async pollOpenObjects() { requests += 1; return { objects: [] } },
    async pollChanges() { requests += 1; return { objects: [], prs: [] } },
  }
  const logs = []
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: async () => {}, log: message => logs.push(message),
  })
  const escaped = await whileWatchingRejections(async () => {
    await domain.close()
    await poller.poll()
    await poller.stop()
  })
  assert.deepEqual(escaped, [])
  assert.equal(requests, 0, 'a round that cannot read its state never asks the platform')
})

test('readiness watcher: stop() waits for the in-flight poll and swallows a closed-store failure', async () => {
  const pr = {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'tracking', title: 'PR', links: [], source: { kind: 'run', runId: 'r1' },
    externalState: 'open', headSha: 'head-1', createdAt: 't', updatedAt: 't',
  }
  const { repo, domain } = await fakeRepo({ tickets: { [pr.ticketId]: pr } })
  const view = deferred()
  const forge = {
    async viewPr() { return await view.promise },
  }
  const marker = {
    linkedIssueOf: () => null,
    notified: () => false,
    mark: async () => ({ done: true }),
  }
  const logs = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: message => logs.push(message) })
  const escaped = await whileWatchingRejections(async () => {
    const polling = watcher.poll()
    await settle()
    const stopping = watcher.stop()
    await domain.close()
    view.resolve({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' })
    await polling
    await stopping
  })
  assert.deepEqual(escaped, [])
})

test('readiness watcher: a poll after stop() reads nothing', async () => {
  const pr = {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'tracking', title: 'PR', links: [], source: { kind: 'run', runId: 'r1' },
    externalState: 'open', headSha: 'head-1', createdAt: 't', updatedAt: 't',
  }
  const { repo, domain } = await fakeRepo({ tickets: { [pr.ticketId]: pr } })
  let views = 0
  const forge = { async viewPr() { views += 1; return { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pending' } } }
  const marker = { linkedIssueOf: () => null, notified: () => false, mark: async () => ({ done: true }) }
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  await watcher.stop()
  await domain.close()
  const before = domain.accesses.length
  await watcher.poll()
  assert.equal(views, 0)
  assert.equal(domain.accesses.length, before)
})

/**
 * A host context whose `gh` request stays pending until the test releases the
 * gate, so one background round (a poll's Issue list, or a readiness pass's
 * `gh pr view`) can be held in flight across `stop()`.
 */
function serviceContext(gate, { holdViewPr = false } = {}) {
  // `start()` awaits its first readiness pass, so the gate is armed only after
  // start returns: from then on the next pass is the one held in flight.
  const control = { hold: false, held: 0 }
  const domain = memoryDomain()
  const result = (exitCode, text = '') => ({
    done: Promise.resolve({ exitCode }),
    collected: { stdout: { readFrom: () => ({ text }) }, stderr: { readFrom: () => ({ text: '' }) } },
  })
  const held = text => {
    control.held += 1
    return {
      done: gate.promise.then(() => ({ exitCode: 0 })),
      collected: { stdout: { readFrom: () => ({ text }) }, stderr: { readFrom: () => ({ text: '' }) } },
    }
  }
  const prView = JSON.stringify({
    number: 9, title: 'PR', url: 'u', state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
    statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    headRefName: 'feature', headRefOid: 'head-1', baseRefName: 'main', baseRefOid: 'base-1',
    body: '', updatedAt: '2026-12-30T00:00:00.000Z',
  })
  const ctx = {
    get(name) {
      if (name !== 'subprocess') return undefined
      return {
        spawn({ argv }) {
          const command = argv.join(' ')
          if (command.includes('api user')) return result(0, JSON.stringify({ login: 'bot' }))
          if (holdViewPr) return control.hold && command.startsWith('gh pr view') ? held(prView) : result(0, prView)
          if (command.includes('/issues?')) return control.hold ? held('[]') : result(0, '[]')
          return result(0, '[]')
        },
      }
    },
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async () => ({ id: 'w1' }), get: () => undefined },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  return { ctx, domain, control }
}

test('service: stop() drains an in-flight poll before closing the domain, and nothing escapes', async () => {
  const gate = deferred()
  const { ctx, domain, control } = serviceContext(gate)
  const logs = []
  const service = await createService({
    ctx,
    config: { pollIntervalMs: 20, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] },
    log: message => logs.push(message),
    adapters: new Map(),
  })
  const escaped = await whileWatchingRejections(async () => {
    await service.start()
    // Let the poll timer start a round that the fake `gh` holds open.
    control.hold = true
    await new Promise(resolve => setTimeout(resolve, 40))
    const stopping = service.stop()
    // The held platform request fails while the plugin is stopping: exactly the
    // 2026-12-30 production failure.
    gate.reject(new Error('gh api crashed while reloading'))
    await stopping
  })
  assert.ok(control.held > 0, 'a poll round really was in flight when stop() began')
  assert.deepEqual(escaped, [])
  assert.equal(domain.closed, true)
  assert.deepEqual(domain.afterClose, [], 'no store access happens after the domain is closed')
})

test('service: a readiness timer round in flight is drained too, with nothing escaping', async () => {
  const gate = deferred()
  const { ctx, domain, control } = serviceContext(gate, { holdViewPr: true })
  const logs = []
  const service = await createService({
    ctx,
    config: { pollIntervalMs: 0, readinessPollMs: 20, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] },
    log: message => logs.push(message),
    adapters: new Map(),
  })
  await service.repo.tickets.put('w1|o/r|pr|9', {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'tracking', title: 'PR', links: [], source: { kind: 'run', runId: 'r1' },
    externalState: 'open', headSha: 'head-1', createdAt: 't', updatedAt: 't',
  })
  const escaped = await whileWatchingRejections(async () => {
    await service.start()
    control.hold = true
    await new Promise(resolve => setTimeout(resolve, 40))
    const stopping = service.stop()
    gate.reject(new Error('gh pr view crashed while reloading'))
    await stopping
  })
  assert.ok(control.held > 0, 'a readiness pass really was in flight when stop() began')
  assert.deepEqual(escaped, [])
  assert.equal(domain.closed, true)
  assert.deepEqual(domain.afterClose, [], 'no store access happens after the domain is closed')
})
