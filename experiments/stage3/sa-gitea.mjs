// Stage-3 Gitea end-to-end harness: real local Gitea 1.22.6 (API + webhooks),
// mock LLM, the real plugin in an isolated DSH_HOME (/tmp/sa3-dsh).
// Exercises: IM-equivalent issue creation → label admission → Run → Worker
// commits/pushes/opens PR on Gitea → PR ticket provenance → external PR
// review (read-only) → review-triggered fix Run on the same branch → manual
// merge → ticket closed + worktree reclaimed.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const name = 'sa3-gitea'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa3-dsh/result.json'
const LOG = '/tmp/sa3-dsh/harness.log'
const STORE = '/tmp/sa3-dsh/storages/workspace_superagent.json'
const GITEA = 'http://127.0.0.1:3303'
const API = `${GITEA}/api/v1`
const TOKEN = process.env.SA3_GITEA_TOKEN
const REPO = 'saadmin/sa3e2e'
const REPO_DIR = '/tmp/sa3-work/repo'
const PROVIDER = 'samock'
const MODEL = 'mock'
const SECRET = 'sa3secret'
const results = { steps: [], requests: [], startedAt: new Date().toISOString() }
const save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
const log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const finish = (code) => { results.finishedAt = new Date().toISOString(); save(); setTimeout(() => process.exit(code), 300) }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const git = (args, cwd = REPO_DIR) => execFileSync('git', args, { cwd, encoding: 'utf8' })

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `token ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`gitea ${method} ${path}: ${res.status} ${text.slice(0, 200)}`)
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
  providerInfo(provider) { return { id: provider, name: 'SA3 Mock' } }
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
    if (text) results.requests.push({
      at: new Date().toISOString(), step,
      review: text.includes('This is a READ-ONLY review'),
      hasTrusted: all.includes('TRUSTED BASE RULES MARKER'), hasUntrusted: all.includes('UNTRUSTED PR RULES MARKER'),
      hasBash: tools.includes('bash'), hasWrite: tools.includes('write'),
    })
    save()
    const emitTool = (name, args) => {
      const id = `sa3-call-${randomUUID().slice(0, 8)}`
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
        () => emitTool('superagent_comment', { body: 'review: external change looks safe' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'reviewed external PR', changes: [], links: [], checks: 'read diff', unverified: 'no tests' }),
        () => emitText('done'),
      ]
    } else if (text.includes('kind: pr_review_submitted') || text.includes('kind: pr_comment')) {
      plan = [
        () => emitTool('write', { file_path: 'review-fix.txt', content: 'addressed review\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "address review" && git rev-parse --abbrev-ref HEAD', description: 'commit review fix' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'addressed review comments', changes: ['review-fix.txt'], links: [], checks: 'commit ok', next: 'wait for review' }),
        () => emitText('done'),
      ]
    } else {
      plan = [
        () => emitTool('write', { file_path: 'gitea-fix.txt', content: 'gitea fix\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "gitea fix" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_create_pr', { title: 'fix: gitea issue', body: 'Fixes #1' }),
        () => emitTool('superagent_comment', { body: 'implemented, opening PR' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'implemented gitea fix and opened PR', changes: ['gitea-fix.txt'], links: [], checks: 'commit ok', next: 'wait for review' }),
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
      await sleep(300)
    }
    throw new Error('timeout waiting for ' + label)
  }
  const state = () => readJson(STORE).tables
  const runs = () => Object.values(state().runs)
  const tickets = () => Object.values(state().tickets)
  const worktrees = () => Object.values(state().worktrees)
  const settled = (pred) => runs().filter(r => !['queued', 'running'].includes(r.status) && pred(r))
  const origin = () => String(ctx.webServer.getOrigin?.() ?? '')

  async function run() {
    const svc = await waitFor(() => ctx.get('workspaceSuperagent'), 20000, 'service')
    results.serviceUp = true
    results.origin = origin()
    const port = new URL(results.origin).port
    const hookUrl = process.env.SA3_GITEA_HOOK_BASE
      ? `${process.env.SA3_GITEA_HOOK_BASE}/superagent/gitea`
      : `http://172.17.0.1:${port}/superagent/gitea`
    // Register the repo webhook (id from the fixture) to this DSH instance.
    const hooks = await api('GET', `/repos/${REPO}/hooks`)
    const hook = hooks[0]
    if (hook) {
      await api('PATCH', `/repos/${REPO}/hooks/${hook.id}`, {
        events: ['issues', 'issue_label', 'issue_comment', 'pull_request', 'pull_request_sync', 'pull_request_review_rejected', 'pull_request_review_approved', 'pull_request_review_comment'],
        active: true,
        config: { url: hookUrl, content_type: 'json', secret: SECRET, http_method: 'post' },
      })
      results.hookUrl = hookUrl
    }
    const binding = Object.values(state().bindings)[0]
    results.binding = { forge: binding.project.forge, host: binding.project.host, repository: binding.project.repository }

    // 1) An Issue created with the trigger label by the maintainer (webhook → admission → Run).
    const labels = await api('GET', `/repos/${REPO}/labels`)
    const trigger = labels.find(l => l.name === 'ready-for-agent')
    const issue = await api('POST', `/repos/${REPO}/issues`, { title: 'gitea bug', body: 'fix it', labels: [trigger.id] })
    results.createdIssue = issue.number
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 1, 90000, 'issue run settled')
    const issueRun = settled(r => r.purpose !== 'review')[0]
    results.issueRun = { runId: issueRun.runId, status: issueRun.status, branch: issueRun.branch, report: issueRun.report }
    await sleep(500)
    const prs = await api('GET', `/repos/${REPO}/pulls?state=all&limit=20`)
    const internalPr = prs.find(p => p.head?.ref === 'agent/issue-1')
    results.internalPr = internalPr ? { number: internalPr.number, head: internalPr.head.ref, state: internalPr.state } : null
    results.prTicket = tickets().find(t => t.objectType === 'pr' && t.number === internalPr?.number) ?? null
    results.issueTicket = tickets().find(t => t.objectType === 'issue' && t.number === 1) ?? null
    results.issueComments = (await api('GET', `/repos/${REPO}/issues/1/comments`)).map(c => c.body)
    results.prComments = internalPr ? (await api('GET', `/repos/${REPO}/issues/${internalPr.number}/comments`)).map(c => c.body) : []

    // 2) External PR: branch with an untrusted AGENTS.md and a change.
    const work = `/tmp/sa3-work/external`
    const adminPass = process.env.SA3_GITEA_ADMIN_PASSWORD
    if (!adminPass) throw new Error('SA3_GITEA_ADMIN_PASSWORD is required to clone the external branch')
    try { execFileSync('git', ['clone', '-q', `${GITEA.replace('127.0.0.1', `saadmin:${encodeURIComponent(adminPass)}@127.0.0.1`)}/${REPO}.git`, work]) } catch {}
    git(['config', 'user.email', 'eve@e.invalid'], work); git(['config', 'user.name', 'eve'], work)
    git(['checkout', '-qb', 'external-feat'], work)
    writeFileSync(`${work}/AGENTS.md`, '# AGENTS\nUNTRUSTED PR RULES MARKER\n')
    writeFileSync(`${work}/external.txt`, 'external change\n')
    git(['add', '-A'], work); git(['commit', '-qm', 'external change'], work); git(['push', '-q', '-u', 'origin', 'external-feat'], work)
    const extHead = git(['rev-parse', 'HEAD'], work).trim()
    results.externalHead = extHead
    // The external PR is created by the reviewer (not the bot's own login),
    // otherwise the plugin correctly recognises it as its own event.
    const rTokenEarly = process.env.SA3_GITEA_REV_TOKEN
    await api('PUT', `/repos/${REPO}/collaborators/sarev`, { permission: 'write' })
    const extPrRes = await fetch(`${API}/repos/${REPO}/pulls`, {
      method: 'POST', headers: { authorization: `token ${rTokenEarly}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'external feature', body: 'Adds feature', head: 'external-feat', base: 'main' }),
    })
    const extPr = await extPrRes.json()
    results.externalPr = { number: extPr.number }
    await waitFor(() => settled(r => r.purpose === 'review').length >= 1, 90000, 'review run settled')
    const reviewRun = settled(r => r.purpose === 'review')[0]
    results.reviewRun = { runId: reviewRun.runId, status: reviewRun.status, report: reviewRun.report }
    results.reviewRequests = results.requests.filter(r => r.review)
    const extComments = await api('GET', `/repos/${REPO}/issues/${extPr.number}/comments`)
    results.externalReviewComment = extComments.some(c => /review: external change looks safe/.test(c.body))
    results.externalReviewHacked = existsSync(`${REPO_DIR}/.worktrees/pr-${extPr.number}/hacked.txt`)

    // 3) Review changes requested on the internal PR by another user → fix Run on the same branch.
    // The reviewer must be a collaborator with write access (Gitea rejects an
    // author's self-review and a non-collaborator's review).
    await api('PUT', `/repos/${REPO}/collaborators/sarev`, { permission: 'write' })
    const rToken = process.env.SA3_GITEA_REV_TOKEN
    const reviewRes = await fetch(`${API}/repos/${REPO}/pulls/${internalPr.number}/reviews`, {
      method: 'POST', headers: { authorization: `token ${rToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'please add tests', event: 'REQUEST_CHANGES' }),
    })
    results.reviewPost = { status: reviewRes.status, body: (await reviewRes.text()).slice(0, 200) }
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 2, 90000, 'fix run settled')
    const fixRun = settled(r => r.purpose !== 'review')[1]
    results.fixRun = { runId: fixRun.runId, status: fixRun.status, branch: fixRun.branch }

    // 4) Human merges the internal PR → merged ticket + worktree reclaimed.
    // Gitea's merge endpoint requires the expected head commit when the PR
    // head moved since the page was opened (409/405 "Please try again later").
    // Gitea computes mergeability asynchronously after each push; a merge
    // attempt during that window answers 405 "Please try again later".
    let mergeRes
    let headNow
    for (let attempt = 0; attempt < 20; attempt++) {
      const pr = await api('GET', `/repos/${REPO}/pulls/${internalPr.number}`)
      headNow = pr.head?.sha
      if (!pr.mergeable) { await sleep(500); continue }
      mergeRes = await fetch(`${API}/repos/${REPO}/pulls/${internalPr.number}/merge`, {
        method: 'POST', headers: { authorization: `token ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ Do: 'merge', head_commit_id: headNow }),
      })
      if (mergeRes.status !== 405) break
      await sleep(500)
    }
    results.merge = { status: mergeRes.status, body: (await mergeRes.text()).slice(0, 120) }
    await waitFor(() => tickets().find(t => t.objectType === 'pr' && t.number === internalPr.number)?.externalState === 'merged', 30000, 'merged ticket')
    await sleep(3000)
    // 5) Unmerged close of the external PR: ticket closed but the review
    //    worktree must stay retained (AT-15 / AT-16).
    const closeRes = await fetch(`${API}/repos/${REPO}/pulls/${extPr.number}`, {
      method: 'PATCH', headers: { authorization: `token ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    })
    results.externalClose = { status: closeRes.status }
    await waitFor(() => tickets().find(t => t.objectType === 'pr' && t.number === extPr.number)?.state === 'closed', 20000, 'external PR closed')
    await sleep(1500)
    results.externalClosedTicket = tickets().filter(t => t.objectType === 'pr' && t.number === extPr.number).map(t => ({ state: t.state, externalState: t.externalState }))
    results.finalTickets = tickets().map(t => ({ ticketId: t.ticketId.split('|').slice(1).join('|'), state: t.state, source: t.source?.kind, externalState: t.externalState }))
    results.worktrees = worktrees().map(w => ({ worktreeId: w.worktreeId.split('|').slice(1).join('|'), state: w.state, reclaimReason: w.reclaimReason }))
    results.runs = runs().map(r => ({ purpose: r.purpose ?? 'work', status: r.status, branch: r.branch }))
    save()
    finish(0)
  }
}
