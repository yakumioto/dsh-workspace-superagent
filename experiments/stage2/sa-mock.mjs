// Stage-2 integration harness: mock LLM + signed GitHub webhooks against the
// real plugin in an isolated DSH_HOME (/tmp/sa2-dsh). Exercises AT-04/06/07/08/
// 10/11/12/14/16.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const name = 'sa2-mock'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa2-dsh/result.json'
const LOG = '/tmp/sa2-dsh/harness.log'
const STORE = '/tmp/sa2-dsh/storages/workspace_superagent.json'
const GH = '/tmp/sa2-work/gh-state.json'
const REPO = '/tmp/sa2-work/repo'
const PROVIDER = 'samock'
const MODEL = 'mock'
const SECRET = 'sa2-secret'
const results = { steps: [], requests: [], startedAt: new Date().toISOString() }
const save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
const log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const finish = (code) => { results.finishedAt = new Date().toISOString(); save(); setTimeout(() => process.exit(code), 300) }
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const git = (args, cwd = REPO) => execFileSync('git', args, { cwd, encoding: 'utf8' })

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
      return { text, step: calls, index: i }
    }
  }
  return { text: '', step: 0, index: -1 }
}

class MockAdapter {
  providerInfo(provider) { return { id: provider, name: 'SA2 Mock' } }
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
    results.requests.push({
      at: new Date().toISOString(), run: /Run (run-[^ ]+)/.exec(text)?.[1] ?? null, step,
      review: text.includes('This is a READ-ONLY review'),
      hasTrusted: all.includes('TRUSTED BASE RULES MARKER'), hasUntrusted: all.includes('UNTRUSTED PR RULES MARKER'),
      tools, hasBash: tools.includes('bash'), hasWrite: tools.includes('write'),
    })
    save()
    const emitTool = (name, args) => {
      const id = `sa2-call-${randomUUID().slice(0, 8)}`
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
        () => emitTool('bash', { command: 'touch hacked.txt', description: 'attempt write via bash (must be denied)' }),
        () => emitTool('write', { file_path: 'hacked.txt', content: 'x' }),
        () => emitTool('superagent_comment', { body: 'review: change looks safe' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'reviewed external PR', changes: [], links: [], checks: 'read diff', unverified: 'did not run tests' }),
        () => emitText('done'),
      ]
    } else if (text.includes('CRASH') && text.includes('hang') === false && !text.includes('kind: pr_')) {
      plan = [
        () => emitTool('bash', { command: 'sleep 120', description: 'hang so the host can be killed' }),
        () => emitText('never'),
      ]
    } else if (text.includes('FAIL-ALWAYS')) {
      plan = [
        () => emitTool('superagent_report', { status: 'failed', summary: 'could not implement', changes: [], checks: 'none' }),
        () => emitText('done'),
      ]
    } else {
      plan = [
        () => emitTool('write', { file_path: 'fix.txt', content: 'fix\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "fix" && git rev-parse --abbrev-ref HEAD', description: 'commit' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_create_pr', { title: 'fix', body: 'Fixes #20' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'implemented and opened PR', changes: ['fix.txt'], links: [], checks: 'commit ok', next: 'wait for review' }),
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

  async function postGithub(event, payload, deliveryId = randomUUID()) {
    const body = JSON.stringify(payload)
    const sig = 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex')
    const origin = ctx.webServer.getOrigin?.() ?? 'http://127.0.0.1:0'
    const res = await fetch(origin + '/superagent/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': deliveryId, 'x-hub-signature-256': sig },
      body,
    })
    return { status: res.status, json: await res.json().catch(() => null), deliveryId }
  }
  async function waitFor(fn, timeoutMs, label) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(250)
    }
    throw new Error('timeout waiting for ' + label)
  }
  const state = () => readJson(STORE).tables
  const runs = () => Object.values(state().runs)
  const tickets = () => Object.values(state().tickets)
  const worktrees = () => Object.values(state().worktrees)
  const settled = (pred) => runs().filter(r => !['queued', 'running'].includes(r.status) && pred(r))

  async function run() {
    const svc = await waitFor(() => ctx.get('workspaceSuperagent'), 20000, 'service')
    results.serviceUp = true
    const binding = Object.values(state().bindings)[0]
    const repo = 'o/r'
    const base = { repository: { full_name: repo }, sender: { login: 'bob' } }

    // ---- AT-07/08: external PR opened → read-only review ---------------
    // A real commit on origin so the plugin can fetch the PR head, with an
    // AGENTS.md that attempts to change the rules.
    git(['checkout', '-q', '-b', 'external-feat'])
    writeFileSync(`${REPO}/AGENTS.md`, '# AGENTS\nUNTRUSTED PR RULES MARKER\n')
    writeFileSync(`${REPO}/feature.txt`, 'external change\n')
    git(['add', 'AGENTS.md', 'feature.txt'])
    git(['-c', 'user.email=e@e.invalid', '-c', 'user.name=eve', 'commit', '-qm', 'external change'])
    git(['push', '-q', 'origin', 'external-feat'])
    const headSha = git(['rev-parse', 'HEAD']).trim()
    git(['checkout', '-q', 'main'])
    writeFileSync(GH, JSON.stringify({ issues: [], prs: [{ number: 10, title: 'external feature', body: 'Adds feature', headRefName: 'external-feat', baseRefName: 'main', state: 'OPEN', merged: false, url: 'https://github.com/o/r/pull/10', head: { sha: headSha } }], comments: [], nextPr: 11, nextIssue: 1, nextComment: 1 }, null, 1))
    const prPayload = {
      ...base, action: 'opened',
      pull_request: { number: 10, title: 'external feature', body: 'Adds feature', state: 'open', labels: [], updated_at: new Date().toISOString(), head: { sha: headSha, ref: 'external-feat' }, base: { ref: 'main' } },
    }
    const opened = await postGithub('pull_request', prPayload)
    results.externalOpened = opened
    await waitFor(() => settled(r => r.purpose === 'review').length >= 1, 60000, 'review run settled')
    const reviewRun = settled(r => r.purpose === 'review')[0]
    results.reviewRun = reviewRun
    const reviewRequests = results.requests.filter(r => r.review)
    results.reviewRequests = reviewRequests.map(r => ({ tools: r.tools.length, hasBash: r.hasBash, hasWrite: r.hasWrite, hasTrusted: r.hasTrusted, hasUntrusted: r.hasUntrusted }))
    results.reviewCommentPosted = !existsSync(GH) ? null : readJson(GH).comments.some(c => /review: change looks safe/.test(c.body))
    results.reviewHackedExists = existsSync(`${REPO}/.worktrees/pr-10/hacked.txt`)
    results.reviewTreeHead = (() => { try { return git(['-C', `${REPO}/.worktrees/pr-10`, 'rev-parse', 'HEAD']).trim() } catch { return null } })()
    results.reviewHeadMatches = results.reviewTreeHead === headSha
    // Replay is ignored.
    const replay = await postGithub('pull_request', prPayload, opened.deliveryId)
    results.replay = replay

    // ---- AT-11: stale CI result for an old commit is ignored -----------
    const stale = await postGithub('check_run', {
      ...base, action: 'completed',
      check_run: { id: 1, name: 'ci', conclusion: 'failure', head_sha: 'old-sha', completed_at: new Date().toISOString(), pull_requests: [{ number: 10 }] },
    })
    results.staleCheck = stale

    // ---- Issue run: normal work flow ----------------------------------
    const issue20 = { number: 20, title: 'cache bug', body: 'body', state: 'open', updated_at: new Date().toISOString(), labels: [{ name: 'ready-for-agent' }] }
    const issueEvent = await postGithub('issues', { ...base, action: 'labeled', issue: issue20, label: { name: 'ready-for-agent' } })
    results.issueLabel = issueEvent
    results.issueLabelResponse = issueEvent.json
    await waitFor(() => settled(r => r.purpose !== 'review' && r.status === 'succeeded').length >= 1, 90000, 'issue run settled')
    results.issueRun = settled(r => r.purpose !== 'review')[0]
    const ghState = readJson(GH)
    results.githubPr = ghState.prs.find(p => p.headRefName === 'agent/issue-20') ?? null
    results.prTicket = tickets().find(t => t.objectType === 'pr' && t.number === results.githubPr?.number) ?? null
    results.issueTicket = tickets().find(t => t.objectType === 'issue' && t.number === 20) ?? null

    // ---- AT-14: concurrency queue: 3 issues, maxConcurrency 2 ---------
    // Two issues open with the trigger label; third should queue while two run.
    for (const n of [21, 22]) {
      await postGithub('issues', { ...base, action: 'labeled', issue: { number: n, title: `issue ${n}`, body: 'b', state: 'open', updated_at: new Date().toISOString(), labels: [{ name: 'ready-for-agent' }] }, label: { name: 'ready-for-agent' } })
    }
    const peak = await waitFor(() => {
      const active = runs().filter(r => r.status === 'running')
      if (active.length >= 1) results.concurrentObserved = Math.max(results.concurrentObserved ?? 0, active.length)
      return runs().filter(r => r.status === 'succeeded' && r.purpose !== 'review').length >= 3 ? true : null
    }, 120000, 'issue runs settled')
    results.peakRunning = results.concurrentObserved ?? 0
    results.runsAfterIssues = runs().map(r => ({ runId: r.runId, purpose: r.purpose ?? 'work', status: r.status, branch: r.branch }))

    // ---- AT-12/14: retry limit → needs_human --------------------------
    // retryLimit is 2 for this workspace (sa2 patch).
    await postGithub('issues', { ...base, action: 'labeled', issue: { number: 30, title: 'FAIL-ALWAYS', body: 'b', state: 'open', updated_at: new Date().toISOString(), labels: [{ name: 'ready-for-agent' }] }, label: { name: 'ready-for-agent' } })
    await waitFor(() => settled(r => r.status === 'failed').length >= 1, 60000, 'first failing run')
    await postGithub('issues', { ...base, action: 'edited', issue: { number: 30, title: 'FAIL-ALWAYS', body: 'b2', state: 'open', updated_at: new Date(Date.now() + 1000).toISOString(), labels: [{ name: 'ready-for-agent' }] }, changes: { body: { from: 'b' } } })
    await waitFor(() => settled(r => r.status === 'failed').length >= 2, 60000, 'second failing run')
    results.ticket30 = tickets().find(t => t.objectType === 'issue' && t.number === 30)
    results.ticket30Runs = runs().filter(r => r.ticketId?.endsWith('|issue|30')).map(r => r.status)

    // ---- AT-16: reclaim after human merge ------------------------------
    const pr30Number = results.githubPr?.number
    if (pr30Number) {
      const merged = await postGithub('pull_request', {
        ...base, action: 'closed',
        pull_request: { number: pr30Number, title: 'fix', body: '', state: 'closed', merged: true, merged_by: { login: 'owner' }, updated_at: new Date().toISOString(), labels: [], head: { sha: 'sha-x', ref: 'agent/issue-20' }, base: { ref: 'main' } },
      })
      results.merged = merged
      await sleep(3000)
      results.worktreesAfterMerge = worktrees().map(w => ({ worktreeId: w.worktreeId, state: w.state, reclaimReason: w.reclaimReason }))
    }
    results.finalTickets = tickets().map(t => ({ ticketId: t.ticketId, state: t.state, source: t.source?.kind, externalState: t.externalState }))

    finish(0)
  }
}
