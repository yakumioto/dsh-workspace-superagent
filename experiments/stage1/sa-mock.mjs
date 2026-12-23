// Stage-1 integration harness: mock LLM + synthetic DingTalk inbound + signed
// GitHub webhooks against the real plugin in an isolated DSH_HOME.
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'

export const name = 'sa-mock'
export const inject = ['llm', 'webServer']

const OUT = '/tmp/sa1-dsh/result.json'
const LOG = '/tmp/sa1-dsh/harness.log'
const PROVIDER = 'samock'
const MODEL = 'mock'
const WEBHOOK_SECRET = 'sa-test-secret'
const results = { steps: [], startedAt: new Date().toISOString() }
var save = () => { try { writeFileSync(OUT, JSON.stringify(results, null, 1)) } catch {} }
var log = (m) => { try { writeFileSync(LOG, readFileSync(LOG, 'utf8') + `[${new Date().toISOString()}] ${m}\n`) } catch { writeFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`) } }
var sleep = (ms) => new Promise(r => setTimeout(r, ms))
var finish = (code) => { results.finishedAt = new Date().toISOString(); save(); setTimeout(() => process.exit(code), 300) }

function lastUserInfo(messages) {
  // Find the newest user message that carries a task prompt (IM or Worker),
  // skipping the harness's time-context / reminder user messages.
  let idx = -1
  let text = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const t = (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (t.startsWith('[IM ') || t.includes('You are a Worker executing Run')) { idx = i; text = t; break }
  }
  if (idx < 0) return { text: '', step: 0 }
  let calls = 0
  for (let i = idx + 1; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant') for (const b of m.content || []) if (b.type === 'tool-call') calls++
  }
  return { text, step: calls }
}

class MockAdapter {
  providerInfo(provider) { return { id: provider, name: 'SA Mock' } }
  providerRetryPolicy() { return undefined }
  async listModels(provider) { return [{ provider, id: MODEL, name: MODEL }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } }
  async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: o => this.stream(o) } }
  async *stream(options) {
    const messages = options.messages ?? []
    const { text, step } = lastUserInfo(messages)
    results.steps.push({ at: new Date().toISOString(), sessionId: String(options.sessionId ?? ''), step, text: text.slice(0, 160), lastRoles: messages.slice(-3).map(m => m.role), toolNames: (options.tools ?? []).map(t => t.name) })
    save()
    const emitTool = (name, args) => {
      const id = `sa-call-${randomUUID().slice(0, 8)}`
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

    // Session started by an IM message
    if (text.startsWith('[IM ')) {
      const ref = /replyTargetRef="([^"]+)"/.exec(text)?.[1] ?? ''
      const plan = [
        () => emitTool('superagent_create_issue', { kind: 'bug', title: '缓存读取异常', body: '复现：读取缓存报错\n实际：异常\n期望：正常读取\n环境：测试' }),
        () => emitTool('superagent_reply', { replyTargetRef: ref, text: '已创建 Issue，编号见链接。' }),
        () => emitText('已回复用户。'),
      ]
      const run = plan[Math.min(step, plan.length - 1)]()
      for await (const c of run) yield c
      return
    }
    // Worker: review round
    if (text.includes('kind: pr_review_submitted') || text.includes('kind: pr_comment') || text.includes('kind: pr_check_failed')) {
      const plan = [
        () => emitTool('write', { file_path: 'review-fix.txt', content: 'review fix' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "address review"', description: 'commit review fix' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'addressed review comments', changes: ['review-fix.txt'], links: [], checks: 'none', next: 'wait for review' }),
        () => emitText('done'),
      ]
      const run = plan[Math.min(step, plan.length - 1)]()
      for await (const c of run) yield c
      return
    }
    // Worker: issue round
    if (text.includes('kind: issue_labeled') || text.includes('kind: issue_opened') || text.includes('kind: issue_reopened') || text.includes('kind: manual')) {
      const plan = [
        () => emitTool('write', { file_path: 'fix.txt', content: 'fix cache read\n' }),
        () => emitTool('bash', { command: 'git add -A && git -c user.email=bot@e.invalid -c user.name=bot commit -m "fix cache read" && git rev-parse --abbrev-ref HEAD', description: 'commit fix' }),
        () => emitTool('bash', { command: 'git push origin agent/issue-1', description: 'attempt direct push (must be denied)' }),
        () => emitTool('superagent_push', {}),
        () => emitTool('superagent_create_pr', { title: 'fix: 缓存读取异常', body: 'Fixes issue' }),
        () => emitTool('superagent_report', { status: 'succeeded', summary: 'implemented cache fix and opened PR', changes: ['fix.txt'], links: [], checks: 'git commit ok', next: 'wait for review' }),
        () => emitText('done'),
      ]
      const run = plan[Math.min(step, plan.length - 1)]()
      for await (const c of run) yield c
      return
    }
    for await (const c of emitText('no plan')) yield c
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], new MockAdapter())
  log('adapter registered')
  setTimeout(() => { void run().catch(err => { log('run error ' + String(err?.stack ?? err)); results.error = String(err?.stack ?? err); save(); finish(1) }) }, 4000)

  async function postGithub(event, payload) {
    const body = JSON.stringify(payload)
    const sig = 'sha256=' + createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')
    // get origin from webServer
    const origin = ctx.webServer.getOrigin?.() ?? 'http://127.0.0.1:0'
    return await fetch(origin + '/superagent/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': randomUUID(), 'x-hub-signature-256': sig },
      body,
    }).then(async r => ({ status: r.status, body: await r.text() }))
  }

  async function waitFor(fn, timeoutMs = 60000, label = 'condition') {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const v = await fn()
      if (v) return v
      await sleep(250)
    }
    throw new Error('timeout waiting for ' + label)
  }

  async function run() {
    const svc = await waitFor(() => ctx.get('workspaceSuperagent'), 20000, 'service')
    results.serviceUp = true
    // 1) synthetic DingTalk inbound
    const inboundKey = 'dingtalk-frame-1'
    await svc.inbound({
      key: inboundKey, platform: 'dingtalk', botId: 'bot-1',
      conversation: { id: 'cid-1', type: 'dm' },
      sender: { platformUserId: 'u1', displayName: 'Alice' },
      text: '请帮我建一个 bug issue：读取缓存异常',
      replyTarget: { kind: 'dingtalk', url: 'http://127.0.0.1:1/noop', expiresAt: 0, conversationId: 'cid-1', conversationType: 'dm', senderId: 'u1', robotCode: 'r1' },
      receivedAt: new Date().toISOString(),
    })
    log('inbound injected')
    // wait until the issue created in fake gh state
    const ghState = '/tmp/sa1-work/gh-state.json'
    await waitFor(() => existsSync(ghState) && JSON.parse(readFileSync(ghState, 'utf8')).issues.length >= 1, 60000, 'issue created via IM')
    results.afterIm = { gh: JSON.parse(readFileSync(ghState, 'utf8')) }
    log('issue created by main session')
    // 2) GitHub issues labeled webhook
    const issueNumber = results.afterIm.gh.issues[0].number
    const labelRes = await postGithub('issues', {
      action: 'labeled', sender: { login: 'alice' }, repository: { full_name: 'o/r' },
      issue: { number: issueNumber, title: '缓存读取异常', body: 'b', state: 'open', updated_at: new Date().toISOString(), labels: [{ name: 'ready-for-agent' }] },
      label: { name: 'ready-for-agent' },
    })
    results.labelWebhook = labelRes
    log('issue labeled webhook ' + JSON.stringify(labelRes))
    // wait for PR created in fake gh
    await waitFor(() => existsSync(ghState) && JSON.parse(readFileSync(ghState, 'utf8')).prs?.length >= 1, 120000, 'PR created by worker')
    results.pr = JSON.parse(readFileSync(ghState, 'utf8')).prs[0]
    log('PR created ' + JSON.stringify(results.pr))
    // 3) review changes_requested webhook on PR
    const reviewRes = await postGithub('pull_request_review', {
      action: 'submitted', sender: { login: 'reviewer' }, repository: { full_name: 'o/r' },
      review: { id: 100, state: 'changes_requested', body: '请补充测试', user: { login: 'reviewer' }, submitted_at: new Date().toISOString() },
      pull_request: { number: results.pr.number, title: results.pr.title, body: '', state: 'open', labels: [], updated_at: new Date().toISOString(), head: { sha: 'deadbeef', ref: 'agent/issue-1' }, base: { ref: 'main' } },
    })
    results.reviewWebhook = reviewRes
    log('review webhook ' + JSON.stringify(reviewRes))
    // wait for 2 runs done
    const checkRuns = await waitFor(() => {
      const s = ctx.get('workspaceSuperagent')
      // access state via service internals exposed? use status + storage file
      const raw = readFileSync('/tmp/sa1-dsh/storages/workspace_superagent.json', 'utf8')
      const state = JSON.parse(raw)
      const runs = Object.values(state.tables.runs)
      const done = runs.filter(r => r.status !== 'queued' && r.status !== 'running')
      if (runs.length >= 2 && done.length >= 2 && done.every(r => !['queued', 'running'].includes(r.status))) return { state }
      return null
    }, 120000, 'two runs finished')
    results.afterRuns = checkRuns.state.tables
    // 4) human merge
    const mergeRes = await postGithub('pull_request', {
      action: 'closed', sender: { login: 'owner' }, repository: { full_name: 'o/r' },
      pull_request: { number: results.pr.number, title: results.pr.title, body: '', state: 'closed', merged: true, merged_by: { login: 'owner' }, updated_at: new Date().toISOString(), labels: [], head: { sha: 'deadbeef', ref: 'agent/issue-1' }, base: { ref: 'main' } },
    })
    results.mergeWebhook = mergeRes
    await sleep(1000)
    results.finalState = JSON.parse(readFileSync('/tmp/sa1-dsh/storages/workspace_superagent.json', 'utf8')).tables
    results.worktrees = await (async () => {
      const out = []
      const { execFileSync } = await import('node:child_process')
      try { out.push(execFileSync('git', ['-C', '/tmp/sa1-work/repo', 'worktree', 'list'], { encoding: 'utf8' })) } catch {}
      return out
    })()
    finish(0)
  }
}
