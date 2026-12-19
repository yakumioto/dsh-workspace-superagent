// Stage-2 crash/restart harness. Two phases share one isolated DSH_HOME:
//   SA2_PHASE=crash    start a Run whose Worker hangs in bash, then SIGKILL the
//                      host process mid-Run (AT-13).
//   SA2_PHASE=recover  restart: the old Run must be `interrupted` (not
//                      succeeded/restarted), its ticket needs_human, and a
//                      pending InboundQueueItem injected into storage must be
//                      redelivered to the Main Session.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'

export const name = 'sa2-crash'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa2-dsh/crash-result.json'
const LOG = '/tmp/sa2-dsh/crash.log'
const STORE = '/tmp/sa2-dsh/storages/workspace_superagent.json'
const GH = '/tmp/sa2-work/gh-state.json'
const PROVIDER = 'samock'
const MODEL = 'mock'
const SECRET = 'sa2-secret'
const phase = process.env.SA2_PHASE ?? 'crash'
const results = { phase, startedAt: new Date().toISOString(), imRequests: [] }
const save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
const log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

class MockAdapter {
  providerInfo(provider) { return { id: provider, name: 'SA2 Crash Mock' } }
  providerRetryPolicy() { return undefined }
  async listModels(provider) { return [{ provider, id: MODEL, name: MODEL }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } }
  async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: o => this.stream(o) } }
  async *stream(options) {
    const messages = options.messages ?? []
    const text = (() => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]
        if (m.role !== 'user') continue
        const t = (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
        if (t.startsWith('[IM ') || t.includes('You are a Worker executing Run')) return t
      }
      return ''
    })()
    if (text.startsWith('[IM ')) {
      results.imRequests.push(text.slice(0, 200)); save()
      const ref = /replyTargetRef="([^"]+)"/.exec(text)?.[1] ?? ''
      if (results.imRequests.length > 1) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'answered' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answered' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const args = JSON.stringify({ replyTargetRef: ref, text: 'restart replay answered' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: `c-${randomUUID().slice(0, 6)}`, name: 'superagent_reply', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `c-${randomUUID().slice(0, 6)}`, name: 'superagent_reply', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    // Worker: hang in bash so the host can be SIGKILLed mid-turn.
    const args = JSON.stringify({ command: 'sleep 120', description: 'hang during run' })
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: 'crash-call', name: 'bash', argumentsDelta: args }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'crash-call', name: 'bash', arguments: args } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], new MockAdapter())
  setTimeout(() => { void run().catch(err => { log('run error ' + String(err?.stack ?? err)); results.error = String(err?.stack ?? err); save(); process.exit(1) }) }, 4000)

  async function postGithub(event, payload) {
    const body = JSON.stringify(payload)
    const sig = 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex')
    const origin = ctx.webServer.getOrigin?.() ?? 'http://127.0.0.1:0'
    const res = await fetch(origin + '/superagent/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': randomUUID(), 'x-hub-signature-256': sig },
      body,
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  async function waitFor(fn, timeoutMs, label) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(200)
    }
    throw new Error('timeout: ' + label)
  }

  async function run() {
    await waitFor(() => ctx.get('workspaceSuperagent') && existsSync(STORE), 20000, 'service')
    if (phase === 'crash') {
      const svc = ctx.get('workspaceSuperagent')
      const state = readJson(STORE).tables
      const binding = Object.values(state.bindings)[0]
      await svc.ingest(binding.workspaceId, {
        providerEventId: 'crash-issue-50', repository: 'o/r', objectType: 'issue', number: 50, kind: 'issue_labeled',
        actor: 'bob', version: new Date().toISOString(), labels: ['ready-for-agent'], title: 'CRASH', body: 'hang', state: 'open',
      })
      let runRow
      await waitFor(() => {
        try {
          const runs = Object.values(readJson(STORE).tables.runs)
          runRow = runs.find(r => r.status === 'running')
          return runRow
        } catch { return null }
      }, 30000, 'run running')
      results.startedRun = { runId: runRow.runId, status: runRow.status, sessionId: runRow.sessionId }
      results.startedAtCrash = new Date().toISOString()
      save()
      log(`run ${runRow.runId} running; killing host`)
      await sleep(500)
      process.kill(process.pid, 'SIGKILL')
      return
    }
    // recover phase
    await sleep(5000)
    const tables = readJson(STORE).tables
    results.runs = Object.values(tables.runs).map(r => ({ runId: r.runId, status: r.status, error: r.error }))
    results.tickets = Object.values(tables.tickets).map(t => ({ ticketId: t.ticketId, state: t.state, waitReason: t.waitReason }))
    results.inbound = Object.values(tables.inbound).map(i => ({ key: i.key, state: i.state }))
    results.outbox = Object.values(tables.outbox).map(o => ({ outboxId: o.outboxId, status: o.status }))
    results.agentsLive = (ctx.get('agents')?.list?.() ?? []).map(a => String(a.id))
    // A new event on a *different* ticket still starts a new Run while the
    // interrupted one waits for a human.
    const svc = ctx.get('workspaceSuperagent')
    const state = readJson(STORE).tables
    const binding = Object.values(state.bindings)[0]
    const started = await svc.ingest(binding.workspaceId, {
      providerEventId: 'recover-issue-51', repository: 'o/r', objectType: 'issue', number: 51, kind: 'issue_labeled',
      actor: 'bob', version: new Date().toISOString(), labels: ['ready-for-agent'], title: 'after restart', body: 'work', state: 'open',
    })
    results.recoverIngest = started
    await sleep(4000)
    const after = readJson(STORE).tables
    results.runsAfter = Object.values(after.runs).map(r => ({ runId: r.runId, status: r.status }))
    results.ticketsAfter = Object.values(after.tickets).map(t => ({ ticketId: t.ticketId, state: t.state }))
    save()
    setTimeout(() => process.exit(0), 200)
  }
}
