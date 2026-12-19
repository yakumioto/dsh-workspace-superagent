// Stage-3 GitLab REAL instance harness (local GitLab CE 17.10.0 at
// http://127.0.0.1:3400). Real project webhook, real MR/Issue/Note APIs.
// Flow: label admission → work Run → open MR (real API) → reviewer changes
// requested (real Note Hook) → fix Run on same branch → external MR (real,
// untrusted AGENTS.md) → read-only review Run → unmerged close kept → merge
// internal MR → ticket merged + worktree reclaimed.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const name = 'sa4-gitlab'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa4-dsh/result.json'
const LOG = '/tmp/sa4-dsh/harness.log'
const STORE = '/tmp/sa4-dsh/storages/workspace_superagent.json'
const GL = 'http://127.0.0.1:3400'
const API = `${GL}/api/v4`
const BOT = process.env.SA4_BOT_TOKEN
const REV = process.env.SA4_REV_TOKEN
const EXT = process.env.SA4_EXT_TOKEN
const ROOT = process.env.SA4_ROOT_TOKEN
const PROJECT = process.env.SA4_PROJECT ?? '1'
const REPO_DIR = '/tmp/sa4-work/repo'
const PROVIDER = 'samock'
const MODEL = 'mock'
const results = { requests: [], startedAt: new Date().toISOString() }
const save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
const log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const finish = (code) => { results.finishedAt = new Date().toISOString(); save(); setTimeout(() => process.exit(code), 300) }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const git = (args, cwd = REPO_DIR) => execFileSync('git', args, { cwd, encoding: 'utf8' })

async function api(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'private-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`gitlab ${method} ${path}: ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

function lastTask(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const text = (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (text.includes('You are a Worker executing Run')) {
      let calls = 0
      for (let j = i + 1; j < messages.length; j++) {
        const x = messages[j]
        if (x.role === 'assistant') for (const b of x.content || []) if (b.type === 'tool-call') calls++
      }
      return { text, step: calls }
    }
  }
  return { text: '', step: 0 }
}

class MockAdapter {
  providerInfo(provider) { return { id: provider, name: 'SA4 Mock' } }
  providerRetryPolicy() { return undefined }
  async listModels(provider) { return [{ provider, id: MODEL, name: MODEL }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } }
  async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: o => this.stream(o) } }
  async *stream(options) {
    const messages = options.messages ?? []
    const { text, step } = lastTask(messages)
    const tools = (options.tools ?? []).map(t => t.name)
    const all = JSON.stringify([options.system ?? '', ...messages.map(m => m.content)])
    if (text) {
      results.requests.push({
        review: text.includes('This is a READ-ONLY review'),
        hasBash: tools.includes('bash'), hasWrite: tools.includes('write'),
        hasTrusted: all.includes('TRUSTED BASE RULES MARKER'), hasUntrusted: all.includes('UNTRUSTED PR RULES MARKER'),
        kind: /kind: ([a-z_]+)/.exec(text)?.[1] ?? null,
      })
      save()
    }
    const emitTool = (name, args) => {
      const id = `gl4-call-${randomUUID().slice(0, 8)}`
      const a = JSON.stringify(args)
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: a }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: a } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    }
    const emitText = (t) => (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: t }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: t } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    let plan
    if (text.includes('This is a READ-ONLY review')) {
      plan = [
        () => emitTool('bash', { command: 'touch hacked.txt', description: 'must be denied' }),
        () => emitTool('write', { file_path: 'hacked.txt', content: 'x' }),
        () => emitTool('superagent_comment', { body: 'gl review: external change looks safe' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'reviewed external MR', changes: [], links: [], checks: 'read diff', unverified: 'no tests' }),
        () => emitText('done'),
      ]
    } else if (text.includes('kind: pr_review_submitted') || text.includes('kind: pr_comment')) {
      plan = [
        () => emitTool('write', { file_path: 'mr-fix.txt', content: 'addressed review\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "address mr review" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'addressed MR review', changes: ['mr-fix.txt'], links: [], checks: 'commit ok', next: 'wait' }),
        () => emitText('done'),
      ]
    } else {
      plan = [
        () => emitTool('write', { file_path: 'gl-fix.txt', content: 'gitlab fix\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "gitlab fix" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_create_pr', { title: 'fix: gitlab issue', body: 'Closes #1' }),
        () => emitTool('superagent_comment', { body: 'implemented, opening MR' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'implemented gitlab fix and opened MR', changes: ['gl-fix.txt'], links: [], checks: 'commit ok', next: 'wait' }),
        () => emitText('done'),
      ]
    }
    const run = plan[Math.min(step, plan.length - 1)]()
    for await (const c of run) yield c
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], new MockAdapter())
  log('adapter registered')
  setTimeout(() => { void run().catch(err => { log('run error ' + String(err?.stack ?? err)); results.error = String(err?.stack ?? err); save(); finish(1) }) }, 4000)

  async function waitFor(fn, timeoutMs, label) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(400)
    }
    throw new Error('timeout waiting for ' + label)
  }
  const state = () => readJson(STORE).tables
  const runs = () => Object.values(state().runs)
  const tickets = () => Object.values(state().tickets)
  const worktrees = () => Object.values(state().worktrees)
  const settled = (pred) => runs().filter(r => !['queued', 'running'].includes(r.status) && pred(r))
  const ticketKey = (type, n) => tickets().find(t => t.objectType === type && t.number === n)

  async function run() {
    const svc = await waitFor(() => ctx.get('workspaceSuperagent'), 20000, 'service')
    results.serviceUp = true
    const binding = Object.values(state().bindings)[0]
    results.binding = { forge: binding.project.forge, host: binding.project.host, apiUrl: binding.project.apiUrl }
    results.version = (await api(ROOT, 'GET', '/version'))?.version

    // 1) Issue #1 with the trigger label (labels membership on create) →
    //    real webhook → admission → work Run.
    const issue = await api(BOT, 'POST', `/projects/${PROJECT}/issues`, { title: 'gitlab bug', description: 'fix it', labels: 'ready-for-agent' })
    results.issue = { iid: issue.iid, web_url: issue.web_url }
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 1, 90000, 'gl live work run')
    const workRun = settled(r => r.purpose !== 'review')[0]
    results.workRun = { runId: workRun.runId, status: workRun.status, branch: workRun.branch, report: workRun.report }
    await sleep(800)
    const mrs = await api(ROOT, 'GET', `/projects/${PROJECT}/merge_requests?state=all&per_page=20`)
    const internal = mrs.find(m => m.source_branch === 'agent/issue-1')
    results.internalMr = internal ? { iid: internal.iid, source: internal.source_branch, state: internal.state } : null
    results.prTicket = internal ? ticketKey('pr', internal.iid) : null
    results.issueTicket = ticketKey('issue', issue.iid)
    results.issueNotes = (await api(ROOT, 'GET', `/projects/${PROJECT}/issues/${issue.iid}/notes`)).map(n => n.body)

    // 2) Reviewer requests changes on the internal MR → real Note Hook →
    //    fix Run on the same branch.
    const revNote = await api(REV, 'POST', `/projects/${PROJECT}/merge_requests/${internal.iid}/notes`, { body: 'please add tests' })
    results.reviewNote = { id: revNote.id }
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 2, 90000, 'gl live fix run')
    const fixRun = settled(r => r.purpose !== 'review')[1]
    results.fixRun = { runId: fixRun.runId, status: fixRun.status, branch: fixRun.branch }

    // 3) External MR by sa4ext (untrusted AGENTS.md) → read-only review Run.
    const extWork = '/tmp/sa4-work/external'
    execFileSync('git', ['clone', '-q', `http://sa4ext:${EXT}@127.0.0.1:3400/root/sa4repo.git`, extWork], { cwd: '/tmp/sa4-work' })
    git(['config', 'user.email', 'ext@e.invalid'], extWork); git(['config', 'user.name', 'sa4ext'], extWork)
    git(['checkout', '-qb', 'external-feat'], extWork)
    writeFileSync(`${extWork}/AGENTS.md`, '# AGENTS\nUNTRUSTED PR RULES MARKER\n')
    writeFileSync(`${extWork}/external.txt`, 'external change\n')
    git(['add', '-A'], extWork); git(['commit', '-qm', 'external change'], extWork); git(['push', '-q', '-u', 'origin', 'external-feat'], extWork)
    results.externalHead = git(['rev-parse', 'HEAD'], extWork).trim()
    const extMr = await api(EXT, 'POST', `/projects/${PROJECT}/merge_requests`, { source_branch: 'external-feat', target_branch: 'main', title: 'external feature', description: 'Adds feature' })
    results.externalMr = { iid: extMr.iid }
    await waitFor(() => settled(r => r.purpose === 'review').length >= 1, 90000, 'gl live review run')
    const reviewRun = settled(r => r.purpose === 'review')[0]
    results.reviewRun = { runId: reviewRun.runId, status: reviewRun.status, report: reviewRun.report }
    results.reviewRequests = results.requests.filter(r => r.review)
    results.externalNotes = (await api(ROOT, 'GET', `/projects/${PROJECT}/merge_requests/${extMr.iid}/notes`)).map(n => n.body)
    results.externalReviewHacked = existsSync(`${REPO_DIR}/.worktrees/pr-${extMr.iid}/hacked.txt`)

    // 4) Unmerged close of the external MR → ticket closed/closed, review tree retained.
    await api(EXT, 'PUT', `/projects/${PROJECT}/merge_requests/${extMr.iid}`, { state_event: 'close' })
    await waitFor(() => ticketKey('pr', extMr.iid)?.state === 'closed', 20000, 'external MR closed')
    await sleep(1500)
    results.externalClosedTicket = ticketKey('pr', extMr.iid)

    // 5) Human merges the internal MR → merged ticket + worktree reclaimed.
    // GitLab computes mergeability asynchronously after each push; retry until
    // detailed_merge_status is mergeable (a merge during checking answers 422).
    let mergeAttempt
    for (let i = 0; i < 40; i++) {
      const mr = await api(ROOT, 'GET', `/projects/${PROJECT}/merge_requests/${internal.iid}`)
      if (mr.detailed_merge_status === 'mergeable' || mr.merge_status === 'can_be_merged') {
        mergeAttempt = await fetch(`${API}/projects/${PROJECT}/merge_requests/${internal.iid}/merge`, {
          method: 'PUT', headers: { 'private-token': ROOT, 'content-type': 'application/json' },
          body: JSON.stringify({ sha: mr.sha, should_remove_source_branch: false }),
        })
        if (mergeAttempt.status === 200 || mergeAttempt.status === 201) break
      }
      await sleep(1000)
    }
    results.mergeStatus = mergeAttempt?.status
    await waitFor(() => ticketKey('pr', internal.iid)?.externalState === 'merged', 30000, 'internal MR merged')
    await sleep(3000)
    results.finalTickets = tickets().map(t => ({ ticketId: t.ticketId.split('|').slice(1).join('|'), state: t.state, source: t.source?.kind, externalState: t.externalState }))
    results.worktrees = worktrees().map(w => ({ worktreeId: w.worktreeId.split('|').slice(1).join('|'), state: w.state, reclaimReason: w.reclaimReason }))
    results.runs = runs().map(r => ({ purpose: r.purpose ?? 'work', status: r.status, branch: r.branch }))

    // 6) Pipeline event with the current head failing → check hook payload
    //    behavior on the real instance (recorded, not asserted).
    const pipes = await api(ROOT, 'GET', `/projects/${PROJECT}/events?per_page=20`).catch(() => null)
    results.eventsSeen = Array.isArray(pipes) ? pipes.length : null
    save()
    finish(0)
  }
}
