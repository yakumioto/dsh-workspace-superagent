// Stage-3 GitLab harness: mock LLM + a local GitLab REST v4 stub + documented
// GitLab webhook payloads (delivered to the plugin's /superagent/gitlab route
// with the legacy X-Gitlab-Token header). Exercises the same core flow as the
// Gitea harness against the GitLab ForgePort.

import { writeFileSync, readFileSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createGitlabStub } from './gitlab-stub.mjs'

export const name = 'sa3-gitlab'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa3-dsh/gitlab-result.json'
const LOG = '/tmp/sa3-dsh/gitlab.log'
const STORE = '/tmp/sa3-dsh/storages/workspace_superagent.json'
const REPO_DIR = '/tmp/sa3-work-gitlab/repo'
const REPO = 'saadmin/sa3gl'
const PROVIDER = 'samock'
const MODEL = 'mock'
const TOKEN = process.env.SA3_GL_TOKEN ?? 'glstub'
const results = { requests: [], webhooks: [], startedAt: new Date().toISOString() }
const save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
const log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const finish = (code) => { results.finishedAt = new Date().toISOString(); save(); setTimeout(() => process.exit(code), 300) }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const git = (args, cwd = REPO_DIR) => execFileSync('git', args, { cwd, encoding: 'utf8' })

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
  providerInfo(provider) { return { id: provider, name: 'SA3 GL Mock' } }
  providerRetryPolicy() { return undefined }
  async listModels(provider) { return [{ provider, id: MODEL, name: MODEL }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } }
  async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: o => this.stream(o) } }
  async *stream(options) {
    const { text, step } = lastTask(options.messages ?? [])
    if (text) {
      const tools = (options.tools ?? []).map(t => t.name)
      results.requests.push({ review: text.includes('This is a READ-ONLY review'), step, hasBash: tools.includes('bash'), hasWrite: tools.includes('write') })
    }
    save()
    const emitTool = (name, args) => {
      const id = `gl-call-${randomUUID().slice(0, 8)}`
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
    if (text.includes('kind: pr_review_submitted') || text.includes('kind: pr_comment')) {
      plan = [
        () => emitTool('write', { file_path: 'mr-fix.txt', content: 'addressed mr review\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "address mr review" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'addressed MR review', changes: ['mr-fix.txt'], links: [], checks: 'commit ok', next: 'wait' }),
        () => emitText('done'),
      ]
    } else if (text.includes('This is a READ-ONLY review')) {
      plan = [
        () => emitTool('superagent_comment', { body: 'gitlab review comment' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'reviewed MR', changes: [], links: [], checks: 'read diff', unverified: 'no tests' }),
        () => emitText('done'),
      ]
    } else {
      plan = [
        () => emitTool('write', { file_path: 'gl-fix.txt', content: 'gitlab fix\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "gitlab fix" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_create_pr', { title: 'fix: gitlab issue', body: 'Closes #1' }),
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
  // The GitLab REST v4 stub lives in this process on a fixed test port.
  const stub = createGitlabStub({ token: TOKEN })
  const stubReady = stub.listen(3391, '127.0.0.1')
  setTimeout(() => { void run().catch(err => { log('run error ' + String(err?.stack ?? err)); results.error = String(err?.stack ?? err); save(); finish(1) }) }, 4000)

  async function postGitlab(eventName, payload) {
    const raw = JSON.stringify(payload)
    const origin = String(ctx.webServer.getOrigin?.() ?? '')
    const res = await fetch(`${origin}/superagent/gitlab`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-gitlab-event': eventName,
        'webhook-id': randomUUID(), 'x-gitlab-event-uuid': randomUUID(),
        'x-gitlab-token': process.env.SA3_GL_WEBHOOK_TOKEN,
      },
      body: raw,
    })
    const json = await res.json().catch(() => null)
    results.webhooks.push({ eventName, status: res.status, json })
    save()
    return { status: res.status, json }
  }
  async function waitFor(fn, timeoutMs, label) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(300)
    }
    throw new Error('timeout waiting for ' + label)
  }
  const state = () => readJson(STORE).tables
  const runs = () => Object.values(state().runs)
  const tickets = () => Object.values(state().tickets)
  const settled = (pred) => runs().filter(r => !['queued', 'running'].includes(r.status) && pred(r))
  const project = { id: 1, path_with_namespace: REPO, default_branch: 'main', web_url: 'http://gitlab.local/saadmin/sa3gl' }

  async function run() {
    results.stubPort = await stubReady
    const svc = await waitFor(() => ctx.get('workspaceSuperagent'), 20000, 'service')
    results.serviceUp = true
    const binding = Object.values(state().bindings)[0]
    results.binding = { forge: binding.project.forge, host: binding.project.host, apiUrl: binding.project.apiUrl }

    // 1) Issue Hook open + update(labels changed) → admission → work Run.
    const issuePayload = (action, extra = {}, changes = {}) => ({
      object_kind: 'issue', event_type: 'issue', user: { username: 'maintainer' }, project,
      object_attributes: {
        iid: 1, title: 'gitlab bug', description: 'fix it', state: action === 'close' ? 'closed' : 'opened',
        action, updated_at: new Date().toISOString(), labels: [{ title: 'ready-for-agent' }], ...extra,
      },
      changes,
    })
    results.issueOpen = await postGitlab('Issue Hook', issuePayload('open', { labels: [] }, {}))
    results.issueLabeled = await postGitlab('Issue Hook', issuePayload('update', {}, { labels: { previous: [], current: [{ title: 'ready-for-agent' }] } }))
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 1, 90000, 'gitlab work run')
    const workRun = settled(r => r.purpose !== 'review')[0]
    results.workRun = { runId: workRun.runId, status: workRun.status, branch: workRun.branch }
    await sleep(500)

    // 2) Merge Request Hook: open the same branch the Worker pushed (provenance
    //    already recorded through the ForgePort call + CallIntent).
    const mrPayload = (action, extra = {}, attrs = {}) => ({
      object_kind: 'merge_request', event_type: 'merge_request', user: { username: 'maintainer' }, project,
      object_attributes: {
        iid: 1, title: 'fix: gitlab issue', description: 'Closes #1', state: 'opened', action,
        source_branch: 'agent/issue-1', target_branch: 'main',
        updated_at: new Date().toISOString(), last_commit: { id: git(['rev-parse', 'HEAD']).trim() },
        labels: [], merged_at: null, ...attrs,
      },
    })
    results.mrOpened = await postGitlab('Merge Request Hook', mrPayload('open'))
    await sleep(1000)
    const prTicket = tickets().find(t => t.objectType === 'pr' && t.number === 1)
    results.prTicket = prTicket ? { source: prTicket.source?.kind, state: prTicket.state, links: prTicket.links?.map(l => l.relation) } : null
    results.calls = Object.values(state().calls).map(c => ({ toolName: c.toolName, status: c.status }))

    // 3) Review changes requested → Note on the MR or approval action.
    results.reviewNote = await postGitlab('Note Hook', {
      object_kind: 'note', event_type: 'note', user: { username: 'reviewer' }, project,
      object_attributes: { id: 50, note: 'please add tests', noteable_type: 'MergeRequest', action: 'create', system: false, updated_at: new Date().toISOString() },
      merge_request: { iid: 1, title: 'fix: gitlab issue', state: 'opened', source_branch: 'agent/issue-1', target_branch: 'main', last_commit: { id: git(['rev-parse', 'HEAD']).trim() } },
    })
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 2, 90000, 'gitlab review-fix run')
    const fixRun = settled(r => r.purpose !== 'review')[1]
    results.fixRun = { status: fixRun.status, branch: fixRun.branch }

    // 4) Pipeline Hook failure with the new head → not a trigger once green? Here failed check triggers a Run on MR.
    const head = git(['rev-parse', 'HEAD']).trim()
    results.pipeline = await postGitlab('Pipeline Hook', {
      object_kind: 'pipeline', user: { username: 'ci' }, project,
      object_attributes: { id: 31, name: 'Pipeline', status: 'failed', sha: head, finished_at: new Date().toISOString() },
      merge_request: { iid: 1, title: 'fix: gitlab issue', state: 'opened', source_branch: 'agent/issue-1', target_branch: 'main' },
    })
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 3, 90000, 'gitlab pipeline-fix run')
    results.runs = runs().map(r => ({ purpose: r.purpose ?? 'work', status: r.status, branch: r.branch }))

    // 5) Merge MR hook → ticket merged; Issue closed hook.
    results.mrMerged = await postGitlab('Merge Request Hook', mrPayload('merge', { state: 'merged', merged_at: new Date().toISOString() }))
    results.issueClosed = await postGitlab('Issue Hook', issuePayload('close'))
    await sleep(1000)
    results.finalTickets = tickets().map(t => ({ ticketId: t.ticketId.split('|').slice(1).join('|'), state: t.state, source: t.source?.kind, externalState: t.externalState }))
    results.worktrees = Object.values(state().worktrees).map(w => ({ worktreeId: w.worktreeId.split('|').slice(1).join('|'), state: w.state }))
    results.stubRequests = stub.state.requests.map(r => `${r.method} ${r.path}`)
    save()
    finish(0)
  }
}
