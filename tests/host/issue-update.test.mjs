import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../../src/host/core/service.ts'
import { createSessionHost, ISSUE_UPDATE_SOURCE_KIND } from '../../src/host/core/session-host.ts'
import { buildIssueUpdateMessage, DEFAULT_PROMPTS } from '../../src/host/core/worker-prompt.ts'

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

// Fake gh: issue view/update/label endpoints and the identity call. The
// update call returns the new title; a later view returns the updated snapshot.
function fakeSubprocess(calls) {
  const state = { title: 'Old title', body: 'old body', labels: ['ready-for-agent'], updatedAt: '2026-12-24T01:00:00.000Z' }
  return {
    spawn({ argv }) {
      calls.push(argv)
      const command = argv.join(' ')
      let out = ''
      if (command.includes('api user')) out = JSON.stringify({ login: 'bot' })
      else if (command.includes('issue view 1')) {
        out = JSON.stringify({
          number: 1, title: state.title, url: 'https://x.test/o/r/issues/1', state: 'OPEN',
          body: state.body, labels: state.labels.map(name => ({ name })), updatedAt: state.updatedAt,
        })
      } else if (command.includes('issues/1') && command.includes('-X PATCH')) {
        for (const arg of argv) {
          if (arg.startsWith('title=')) state.title = arg.slice('title='.length)
          if (arg.startsWith('body=')) state.body = arg.slice('body='.length)
        }
        state.updatedAt = '2026-12-24T01:05:00.000Z'
        out = JSON.stringify({ number: 1, title: state.title, html_url: 'https://x.test/o/r/issues/1' })
      } else if (command.includes('issues/1/labels') && command.includes('-X PUT')) {
        state.labels = argv.filter(arg => arg.startsWith('labels[]=')).map(arg => arg.slice('labels[]='.length))
        out = '[]'
      } else if (command.includes('/labels')) out = '[]'
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: out }) }, stderr: { readFrom: () => ({ text: '' }) } },
      }
    },
  }
}

async function makeService() {
  const calls = []
  const domain = memoryDomain()
  const created = []
  const live = new Map()
  const listeners = new Map()
  const steered = []
  const followups = []
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  let minted = 0
  const services = {
    agents: {
      get: id => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        const id = sessionId ?? `session-${++minted}`
        const agent = {
          id, session: { id }, model: { select() {} },
          followup: message => { followups.push({ id, message }) }, cancel() {},
          steer: message => { steered.push({ id, message }) },
        }
        live.set(id, agent)
        created.push(agent)
        return {
          agent,
          dispose: async () => { live.delete(id); emit('session/disposed', agent.session) },
        }
      },
      resume: async ({ resumeSessionId }) => {
        const agent = {
          id: resumeSessionId, session: { id: resumeSessionId }, model: { select() {} },
          followup: message => { followups.push({ id: resumeSessionId, message }) }, cancel() {},
          steer: message => { steered.push({ id: resumeSessionId, message }) },
        }
        live.set(resumeSessionId, agent)
        created.push(agent)
        return { agent, dispose: async () => { live.delete(resumeSessionId); emit('session/disposed', agent.session) } }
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
  return { service, calls, steered, followups, sessionId: created[0].id }
}

/** Create the Ticket for #1 with the given state, plus a running Run when asked. */
async function seedTicket(service, sessionId, { run } = {}) {
  await service.repo.tickets.put('w1|o/r|issue|1', {
    ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: ['ready-for-agent'],
    title: 'Old title', body: 'old body', links: [], lastObservedVersion: '2026-12-24T00:00:00.000Z',
    createdAt: 't', updatedAt: 't',
  })
  if (run) {
    await service.repo.runs.put(run.runId, {
      runId: run.runId, workspaceId: 'w1', ticketId: 'w1|o/r|issue|1',
      triggerEventIds: [], sessionId: run.sessionId ?? sessionId,
      branch: 'agent/issue-1', status: run.status ?? 'running', startedAt: 't',
    })
  }
}

test('superagent_update_issue writes the platform, records a CallIntent and routes the change', async () => {
  const { service, calls, sessionId } = await makeService()
  await seedTicket(service, sessionId)
  const updated = await service.tool.updateIssue(
    { number: 1, title: 'New title', body: 'new body' },
    { agent: { id: sessionId } },
  )
  assert.equal(updated.number, 1)
  assert.equal(updated.title, 'New title')
  assert.equal(updated.steered, false)
  // The platform write used the gh PATCH (title + body).
  const patch = calls.find(argv => argv.join(' ').includes('repos/o/r/issues/1 -X PATCH'))
  assert.ok(patch, 'PATCH issued')
  assert.ok(patch.includes('title=New title'))
  assert.ok(patch.includes('body=new body'))
  // The CallIntent is confirmed with the expected platform state and source.
  const intents = service.repo.allCalls().filter(call => call.toolName === 'superagent_update_issue')
  assert.equal(intents.length, 1)
  assert.equal(intents[0].status, 'confirmed')
  assert.equal(intents[0].inboundKey, 'dingtalk|b1|m1')
  assert.deepEqual(intents[0].expectedExternal, { number: 1, repository: 'o/r', title: 'New title', body: 'new body' })
  assert.equal(intents[0].receipt.issueNumber, 1)
  assert.equal(intents[0].receipt.steered, false)
  assert.equal(intents[0].receipt.handled, true)
  // The Ticket snapshot follows the update.
  const ticket = service.repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.title, 'New title')
  assert.equal(ticket.body, 'new body')
})

test('superagent_update_issue labels-only update replaces the label set', async () => {
  const { service, calls, sessionId } = await makeService()
  await seedTicket(service, sessionId)
  await service.tool.updateIssue({ number: 1, labels: ['ready-for-agent', 'bug'] }, { agent: { id: sessionId } })
  const put = calls.find(argv => argv.join(' ').includes('repos/o/r/issues/1/labels') && argv.includes('PUT'))
  assert.ok(put)
  assert.ok(put.includes('labels[]=bug'))
  assert.equal(service.repo.ticketOf('w1', 'o/r', 'issue', 1).labels.includes('bug'), true)
})

test('superagent_update_issue rejects an unknown/missing Issue and empty or invalid input', async () => {
  const { service, sessionId } = await makeService()
  const exec = { agent: { id: sessionId } }
  await assert.rejects(() => service.tool.updateIssue({ number: 99, title: 'x' }, exec), /not found/)
  await assert.rejects(() => service.tool.updateIssue({ number: 0, title: 'x' }, exec), /positive integer/)
  await assert.rejects(() => service.tool.updateIssue({ number: 1 }, exec), /at least one/)
  await assert.rejects(() => service.tool.updateIssue({ number: 1, title: '  ' }, exec), /must not be empty/)
  await assert.rejects(() => service.tool.updateIssue({ number: 1, title: 'x' }, { agent: { id: 'nobody' } }), /no workspace binding/)
})

test('superagent_update_issue steers into the active Run instead of queuing', async () => {
  const { service, steered, followups, sessionId } = await makeService()
  await seedTicket(service, sessionId, { run: { runId: 'run-1' } })
  // The IM message that opened the Session was delivered with followup; the
  // update must not add another followup (it steers instead).
  const followupsBefore = followups.length
  const updated = await service.tool.updateIssue({ number: 1, title: 'New title', body: 'new body' }, { agent: { id: sessionId } })
  assert.equal(updated.steered, true)
  assert.equal(updated.reason, 'steered')
  assert.equal(steered.length, 1)
  assert.equal(followups.length, followupsBefore)
  const [{ message }] = steered
  assert.equal(message.role, 'user')
  // A steered Issue change is a visible steering message in the GUI: only
  // `source.kind === 'user'` renders as a user/steering bubble; any other kind
  // becomes a folded context injection. The Run/Ticket identity rides along.
  assert.equal(message.source.kind, ISSUE_UPDATE_SOURCE_KIND)
  assert.equal(ISSUE_UPDATE_SOURCE_KIND, 'user')
  assert.equal(message.source.runId, 'run-1')
  assert.equal(message.source.ticketId, 'w1|o/r|issue|1')
  assert.equal(message.source.eventKind, 'issue_edited')
  const text = message.content.map(part => part.text).join('\n')
  assert.match(text, /Issue of this Run was updated/)
  assert.match(text, /#1/)
  assert.match(text, /New title/)
  assert.match(text, /new body/)
  assert.match(text, /not a new request/)
  // No followup and no second Run; the event is handled, not pending.
  assert.equal(service.repo.runsOfTicket('w1|o/r|issue|1').length, 1)
  assert.ok(service.repo.allCalls().some(call => call.toolName === 'superagent_update_issue' && call.receipt.steered === true))
})

test('superagent_update_issue falls back to pending when the active Run has no live Agent', async () => {
  const { service, steered, sessionId } = await makeService()
  await seedTicket(service, sessionId, { run: { runId: 'run-1', sessionId: 'missing-session' } })
  const updated = await service.tool.updateIssue({ number: 1, title: 'New title' }, { agent: { id: sessionId } })
  assert.equal(updated.steered, false)
  assert.equal(updated.reason, 'ticket-busy')
  assert.equal(steered.length, 0)
  const event = [...service.repo.events.entries()].map(([, e]) => e).find(e => e.kind === 'issue_edited')
  assert.equal(event.status, 'pending')
  assert.equal(service.repo.runsOfTicket('w1|o/r|issue|1').length, 1)
})

test('a polled echo of the steered update is suppressed, not steered or queued twice', async () => {
  const { service, steered, sessionId } = await makeService()
  await seedTicket(service, sessionId, { run: { runId: 'run-1' } })
  await service.tool.updateIssue({ number: 1, title: 'New title', body: 'new body' }, { agent: { id: sessionId } })
  assert.equal(steered.length, 1)
  const echo = await service.ingestById('w1', {
    providerEventId: 'poll:github:issue:1:issue_edited:2026-12-24T01:05:00.000Z', kind: 'issue_edited',
    repository: 'o/r', objectType: 'issue', number: 1, actor: 'bot',
    title: 'New title', body: 'new body', labels: ['ready-for-agent'], state: 'open',
    version: '2026-12-24T01:05:00.000Z',
  })
  assert.equal(echo.reason, 'self-event')
  assert.equal(steered.length, 1)
  assert.equal(service.repo.runsOfTicket('w1|o/r|issue|1').length, 1)
})

test('A human edit while a Run is active is steered as well', async () => {
  const { service, steered, sessionId } = await makeService()
  await seedTicket(service, sessionId, { run: { runId: 'run-1' } })
  const result = await service.ingestById('w1', {
    providerEventId: 'poll:github:issue:1:issue_edited:2026-12-24T01:06:00.000Z', kind: 'issue_edited',
    repository: 'o/r', objectType: 'issue', number: 1, actor: 'alice',
    title: 'Human retitled', body: 'human body', labels: ['ready-for-agent'], state: 'open',
    version: '2026-12-24T01:06:00.000Z',
  })
  assert.equal(result.reason, 'steered')
  assert.equal(steered.length, 1)
  assert.match(steered[0].message.content[0].text, /Human retitled/)
  assert.equal(steered[0].message.source.kind, 'user')
})

test('session host steer requires agent.steer, passes the source and returns the message id', () => {
  const host = createSessionHost({ get: () => undefined, on: () => () => {} }, { log: () => {} })
  const messages = []
  const agent = { steer: message => messages.push(message) }
  const id = host.steer(agent, 'hello', { kind: 'superagent', fields: { runId: 'r1' } })
  assert.equal(typeof id, 'string')
  assert.equal(messages.length, 1)
  assert.equal(messages[0].id, id)
  assert.equal(messages[0].role, 'user')
  assert.deepEqual(messages[0].source, { kind: 'superagent', runId: 'r1' })
  assert.equal(messages[0].content[0].text, 'hello')
  assert.throws(() => host.steer({ followup() {} }, 'hello'), /cannot be steered/)
})

test('the steering message tells the Worker it is an update to its current Issue', () => {
  const text = buildIssueUpdateMessage({
    ticket: { number: 7, title: 'Fix cache', body: 'the body', labels: ['ready-for-agent'] },
    event: { kind: 'issue_commented', actor: 'alice', body: 'please also handle X' },
    repository: 'o/r',
  })
  assert.match(text, /^\[SuperAgent\] The Issue of this Run was updated/)
  assert.match(text, /current Issue \(#7\)/)
  assert.match(text, /not a new request/)
  assert.match(text, /issue: #7 \(o\/r\)/)
  assert.match(text, /change: issue_commented/)
  assert.match(text, /actor: alice/)
  assert.match(text, /title: Fix cache/)
  assert.match(text, /the body/)
  assert.match(text, /### New comment from alice/)
  assert.match(text, /please also handle X/)
  assert.match(DEFAULT_PROMPTS.im, /superagent_update_issue/)
})

test('fallback pending update becomes the next Run once the active Run ends', async () => {
  const { service, steered, sessionId } = await makeService()
  await seedTicket(service, sessionId)
  let release
  let executions = 0
  service.runner.execute = async (runId) => {
    executions += 1
    const run = service.repo.runOf(runId)
    if (executions === 1) {
      await service.repo.runs.put(runId, { ...run, status: 'running', sessionId: 'not-live' })
      await new Promise(resolve => { release = resolve })
      await service.repo.runs.put(runId, { ...service.repo.runOf(runId), status: 'succeeded', endedAt: 't' })
      return 'succeeded'
    }
    await service.repo.runs.put(runId, { ...run, status: 'succeeded', endedAt: 't' })
    return 'succeeded'
  }
  // The label starts the first Run.
  const first = await service.ingestById('w1', {
    providerEventId: 'poll:github:issue:1:issue_labeled:2026-12-24T01:00:00.000Z', kind: 'issue_labeled',
    repository: 'o/r', objectType: 'issue', number: 1, actor: 'alice',
    title: 'Old title', body: 'old body', labels: ['ready-for-agent'], state: 'open',
    version: '2026-12-24T01:00:00.000Z',
  })
  assert.ok(first.runId)
  const started = Date.now()
  while (!release && Date.now() - started < 1000) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(release, 'first Run started')
  // The update cannot be steered (no live Agent) and stays pending.
  const updated = await service.tool.updateIssue({ number: 1, title: 'New title' }, { agent: { id: sessionId } })
  assert.equal(updated.steered, false)
  assert.equal(steered.length, 0)
  const pending = [...service.repo.events.entries()].map(([, e]) => e).find(e => e.summary === 'ticket-busy')
  assert.equal(pending.status, 'pending')
  // The active Run ends: reevaluatePending merges the pending update into one next Run.
  const run = service.repo.runOf(first.runId)
  if (run.status === 'running') await service.repo.runs.put(first.runId, { ...run, status: 'succeeded' })
  release()
  const deadline = Date.now() + 1000
  while (service.repo.runsOfTicket('w1|o/r|issue|1').length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  const runs = service.repo.runsOfTicket('w1|o/r|issue|1')
  assert.equal(runs.length, 2)
  assert.equal(service.repo.events.get(pending.eventId).status, 'handled')
})

test('superagent_update_issue with an empty label set clears the Ticket labels too', async () => {
  const { service, sessionId } = await makeService()
  await seedTicket(service, sessionId)
  const updated = await service.tool.updateIssue({ number: 1, labels: [] }, { agent: { id: sessionId } })
  assert.equal(updated.number, 1)
  assert.deepEqual(service.repo.ticketOf('w1', 'o/r', 'issue', 1).labels, [])
  const put = service.repo.allCalls().find(call => call.toolName === 'superagent_update_issue')
  assert.deepEqual(put.expectedExternal.labels, [])
})
