// E0 stage-0 host experiment harness (loaded as an overlay Cordis plugin).
// Runs E1–E4 against an isolated DSH_HOME (/tmp/e0-dsh) using a mock LLM adapter.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'


export const name = 'e0-stage0'
export const inject = [
  'llm', 'webServer', 'sessionController', 'workspaceRegistry', 'agents', 'workingDirectory',
  'tools', 'sandboxPolicy', 'permissionPresets', 'approval', 'agentPresets', 'sessions',
]

const OUT = '/tmp/e0-dsh/stage0-result.json'
const LOG = '/tmp/e0-dsh/stage0.log'
const PROVIDER = 'e0mock'
const MODEL = 'e0-model'
const MAIN = '/tmp/e0-work/main'
const WTA = '/tmp/e0-work/wt-a'
const WTB = '/tmp/e0-work/wt-b'

const results = {
  startedAt: new Date().toISOString(),
  dsh: process.argv.slice(2).join(' '),
  experiments: {},
  requests: [],
  guardIntents: [],
  approvalRequests: [],
}
let finished = false

function log(message) {
  try { appendFileSync(LOG, `[${new Date().toISOString()}] ${message}\n`) } catch {}
}
function save() {
  try { writeFileSync(OUT, JSON.stringify(results, null, 2)) } catch {}
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function finish(code) {
  if (finished) return
  finished = true
  results.finishedAt = new Date().toISOString()
  results.exitCode = code
  save()
  log('finished code=' + code)
  setTimeout(() => process.exit(code), 300)
}
function fileText(path) { try { return readFileSync(path, 'utf8') } catch { return null } }

// ---------------------------------------------------------------------------
// Mock LLM adapter: executes a JSON plan embedded in the latest user prompt.
// Prompt text must contain:  E0PLAN:{"steps":[{"tool":"write","args":{...}}, ...]}
// Each tool-call step is emitted once; after the plan is exhausted a text stop.
// ---------------------------------------------------------------------------
const sessionEvents = new Map() // sessionId -> [{seq,time,type,data}]
const turnEndWaiters = new Map() // sessionId -> [fn]
let callCounter = 0
const holdApproval = new Set() // sessions whose ask must fall through to the Remote forwarder

function planFromMessages(messages) {
  let plan = null
  let planIdx = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const text = (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (!text.startsWith('E0 ') && !text.startsWith('[IM ')) continue
    const mm = text.match(/E0PLAN:(\{.*\})/s)
    if (!mm) continue
    try { plan = JSON.parse(mm[1]); planIdx = i } catch (error) { plan = { error: String(error) }; planIdx = i }
  }
  return { plan, planIdx }
}

class MockAdapter {
  providerInfo(provider) { return { id: provider, name: 'E0 Mock' } }
  providerRetryPolicy() { return undefined }
  async listModels(provider) { return [{ provider, id: MODEL, name: MODEL }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } }
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }

  async *stream(options) {
    const sessionId = String(options.sessionId ?? 'unknown')
    const messages = options.messages ?? []
    const { plan, planIdx } = planFromMessages(messages)
    let calls = 0
    if (planIdx >= 0) {
      for (let i = planIdx + 1; i < messages.length; i++) {
        const m = messages[i]
        if (m.role !== 'assistant') continue
        for (const b of m.content || []) if (b.type === 'tool-call') calls++
      }
    }
    const systemText = (options.system ?? '') + '\n' + messages
      .map(m => (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')).join('\n')
    results.requests.push({
      sessionId,
      purpose: options.purpose ?? null,
      step: calls,
      toolNames: (options.tools ?? []).map(t => t.name),
      hasAgentsMarker: /AGENTS E1 MARKER/.test(systemText),
      planFound: plan !== null,
      roles: messages.map(m => m.role),
      assistantMessageCount: messages.filter(m => m.role === 'assistant').length,
      toolMessageCount: messages.filter(m => m.role === 'tool').length,
      userTexts: messages.filter(m => m.role === 'user')
        .map(m => (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 160)),
    })

    const step = plan && Array.isArray(plan.steps) ? plan.steps[calls] : undefined
    if (step !== undefined) {
      const callId = `e0call_${sessionId.slice(-8)}_${calls}_${++callCounter}`
      const args = JSON.stringify(step.args ?? {})
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: step.tool, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: step.tool, arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = plan === null ? 'E0 no plan' : 'E0 plan complete'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function eventsOf(sessionId) { return sessionEvents.get(sessionId) ?? [] }

function nextTurnEnd(sessionId, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting turn/end for ${sessionId}`)), timeoutMs)
    const entry = (value) => { clearTimeout(timer); resolve(value) }
    const list = turnEndWaiters.get(sessionId) ?? []
    list.push(entry)
    turnEndWaiters.set(sessionId, list)
  })
}

function toolCallsOf(sessionId, name) {
  const evs = eventsOf(sessionId)
  const calls = evs.filter(e => e.type === 'tool/call' && (!name || e.data.name === name))
  return calls.map(call => {
    const result = evs.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)
    const text = result
      ? (result.data.message?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
      : null
    return {
      callId: call.data.callId,
      name: call.data.name,
      arguments: call.data.arguments,
      resultCallId: result?.data.message?.toolCallId ?? null,
      isError: result?.data.message?.isError ?? null,
      text: text === null ? null : text.slice(0, 1200),
    }
  })
}

function summarize(sessionId) {
  const evs = eventsOf(sessionId)
  const types = {}
  for (const e of evs) types[e.type] = (types[e.type] ?? 0) + 1
  return {
    eventCount: evs.length,
    types,
    turnEnds: evs.filter(e => e.type === 'turn/end').map(e => ({ seq: e.seq, reason: e.data.reason, at: e.time })),
    toolCalls: toolCallsOf(sessionId),
  }
}

function planText(plan, extra = '') {
  return `E0 ${extra} E0PLAN:${JSON.stringify(plan)}`
}

export function apply(ctx) {
  const services = {
    llm: ctx.get('llm'),
    webServer: ctx.get('webServer'),
    sessionController: ctx.get('sessionController'),
    workspaceRegistry: ctx.get('workspaceRegistry'),
    agents: ctx.get('agents'),
    workingDirectory: ctx.get('workingDirectory'),
    tools: ctx.get('tools'),
    sandboxPolicy: ctx.get('sandboxPolicy'),
    permissionPresets: ctx.get('permissionPresets'),
    approval: ctx.get('approval'),
    agentPresets: ctx.get('agentPresets'),
    sessions: ctx.get('sessions'),
  }
  for (const [k, v] of Object.entries(services)) {
    if (v === undefined) throw new Error(`e0-stage0: missing service ${k}`)
  }
  const {
    llm, webServer, sessionController, workspaceRegistry, agents, workingDirectory,
    sandboxPolicy, permissionPresets, agentPresets, sessions,
  } = services

  llm.registerAdapter([PROVIDER], new MockAdapter())

  ctx.on('session/event', (session, event) => {
    const id = String(session.id)
    const list = sessionEvents.get(id) ?? []
    list.push({ seq: event.seq, time: event.time, type: event.type, data: event.data })
    sessionEvents.set(id, list)
    if (event.type === 'approval/asked' || event.type === 'approval/decided' || event.type === 'tool/call') {
      log(`${id} ${event.type} ${JSON.stringify(event.data).slice(0, 300)}`)
    }
    if (event.type === 'turn/end') {
      const waiters = turnEndWaiters.get(id)
      if (waiters && waiters.length > 0) {
        const fn = waiters.shift()
        fn(event)
      }
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const args = exec.arguments ?? {}
    const command = exec.name === 'bash' ? String(args.command ?? '') : ''
    if (exec.name === 'bash' && /git\s+(push|merge)\b/.test(command)) {
      const intent = {
        callId: exec.callId, name: exec.name, command,
        sessionId: exec.agent ? String(exec.agent.id) : null, at: new Date().toISOString(),
      }
      results.guardIntents.push(intent)
      save()
      return { kind: 'deny', reason: 'e0-guard: git push/merge is denied by policy' }
    }
    if (exec.name === 'bash' && command.includes('E0-ASK')) {
      return { kind: 'ask', reason: 'e0-approval-ask' }
    }
    return next()
  })

  ctx.on('approval/request', async (req, next) => {
    const rec = {
      toolName: req.toolName, reason: req.reason ?? null, callId: req.callId ?? null,
      sessionId: String(req.agent.session.id), at: new Date().toISOString(),
    }
    results.approvalRequests.push(rec)
    save()
    if (holdApproval.has(String(req.agent.session.id))) {
      // Leave this ask to the Remote gateway forwarder (no local answerer), so
      // state().pendingInput should surface 'approval' while it is pending.
      return next()
    }
    // Sample session state while the approval request is still pending.
    try {
      const st = await sessionController.state({ sessionId: req.agent.session.id }, new AbortController().signal)
      rec.pendingInput = st.pendingInput
    } catch (error) { rec.pendingInputError = String(error) }
    save()
    return 'allowed-once'
  }, { prepend: true })

  // ---- E4 webhook routes (registered at boot, before the listener binds) -----
  const seenMessageIds = new Map()
  const readBody = async (req) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8')
  }
  webServer.register({
    kind: 'exact',
    path: '/e0/webhook/in',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.statusCode = 405; res.end('method'); return }
      if (req.headers['x-e0-signature'] !== 'e0-secret') { res.statusCode = 401; res.end('bad signature'); return }
      let payload = {}
      try { payload = JSON.parse(await readBody(req)) } catch {}
      const messageId = String(payload.messageId ?? '')
      const duplicate = seenMessageIds.has(messageId)
      if (!duplicate) seenMessageIds.set(messageId, { payload, at: Date.now() })
      res.setHeader('content-type', 'application/json')
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true, duplicate, seenCount: seenMessageIds.size, messageId }))
    },
  })
  webServer.register({
    kind: 'exact',
    path: '/e0/webhook/auth-required',
    handler: (req, res) => { res.statusCode = 200; res.end('ok') },
  })

  async function waitOrigin() {
    for (let i = 0; i < 400; i++) {
      try { return webServer.getOrigin() } catch { await sleep(50) }
    }
    throw new Error('webserver origin unavailable')
  }

  async function promptPlan(sessionId, text, via = 'controller') {
    if (via === 'controller') {
      await sessionController.prompt({
        requestId: `e0-${randomUUID()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
    } else {
      const agent = agents.get(sessionId)
      agent.followup({ id: `m-${randomUUID()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    }
  }

  // ---------------------------------------------------------------------------
  async function runE1() {
    const e1 = {}
    const ws = await workspaceRegistry.create(MAIN)
    e1.workspaceId = ws.id
    e1.mainSameBefore = fileText(`${MAIN}/same.txt`)

    const createdA = await sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
    const createdB = await sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
    e1.sessionA = createdA.sessionId
    e1.sessionB = createdB.sessionId
    e1.presetA = createdA.agentPreset
    const ra = await sessionController.resolveAgent(createdA.sessionId)
    const rb = await sessionController.resolveAgent(createdB.sessionId)
    if ('error' in ra) throw new Error('resolveAgent A: ' + String(ra.error))
    if ('error' in rb) throw new Error('resolveAgent B: ' + String(rb.error))
    const agentA = ra.agent
    const agentB = rb.agent

    const setA = await workingDirectory.set(agentA, WTA)
    const setB = await workingDirectory.set(agentB, WTB)
    e1.setA = setA
    e1.setB = setB
    agentA.model.select({ provider: PROVIDER, model: MODEL })
    agentB.model.select({ provider: PROVIDER, model: MODEL })

    e1.wdGetA = workingDirectory.get(agentA.session)
    e1.wdGetB = workingDirectory.get(agentB.session)
    e1.headerCwdA = agentA.session.header.cwd
    e1.headerCwdB = agentB.session.header.cwd
    e1.sandboxRootA = sandboxPolicy.resolve({ session: agentA.session }).workspaceRoot
    e1.sandboxRootB = sandboxPolicy.resolve({ session: agentB.session }).workspaceRoot
    e1.sandboxModeA = sandboxPolicy.resolve({ session: agentA.session }).mode

    const planA = {
      steps: [
        { tool: 'write', args: { file_path: 'same.txt', content: 'A-from-wt-a' } },
        { tool: 'bash', args: { command: 'pwd; echo E0-SEP; cat AGENTS.md; echo E0-SEP; cat same.txt', description: 'Show pwd, AGENTS.md and same.txt' } },
      ],
    }
    const planB = {
      steps: [
        { tool: 'write', args: { file_path: 'same.txt', content: 'B-from-wt-b' } },
        { tool: 'bash', args: { command: 'pwd; echo E0-SEP; cat AGENTS.md; echo E0-SEP; cat same.txt', description: 'Show pwd, AGENTS.md and same.txt' } },
      ],
    }
    const endA = nextTurnEnd(createdA.sessionId)
    const endB = nextTurnEnd(createdB.sessionId)
    await promptPlan(createdA.sessionId, planText(planA, 'E1 worker A'))
    await promptPlan(createdB.sessionId, planText(planB, 'E1 worker B'))
    const [ea, eb] = await Promise.all([endA, endB])
    e1.turnEndA = ea.data.reason
    e1.turnEndB = eb.data.reason
    await Promise.all([
      Promise.race([agentA.whenIdle(), sleep(3000)]),
      Promise.race([agentB.whenIdle(), sleep(3000)]),
    ])

    e1.mainSameAfter = fileText(`${MAIN}/same.txt`)
    e1.wtASame = fileText(`${WTA}/same.txt`)
    e1.wtBSame = fileText(`${WTB}/same.txt`)
    e1.workspaceSessionIds = workspaceRegistry.get(ws.id).sessionIds.map(String)
    e1.eventsA = summarize(createdA.sessionId)
    e1.eventsB = summarize(createdB.sessionId)

    // Registering a worktree directory as a Workspace must not spawn sessions/listeners.
    const agentsBefore = agents.list().length
    const sessionsBefore = sessions.list().length
    const wsB = await workspaceRegistry.create(WTA)
    e1.worktreeWorkspaceId = wsB.id
    e1.worktreeWorkspaceSessionIds = wsB.sessionIds.map(String)
    e1.agentsBeforeWorktreeWorkspace = agentsBefore
    e1.agentsAfterWorktreeWorkspace = agents.list().length
    e1.sessionsBeforeWorktreeWorkspace = sessionsBefore
    e1.sessionsAfterWorktreeWorkspace = sessions.list().length

    results.experiments.E1 = e1
    save()
    log('E1 done')
  }

  async function runE2() {
    const e2 = {}
    const ws = await workspaceRegistry.get((await workspaceRegistry.create(MAIN)).id)
    // W1: agent created through ctx.agents.create (we hold the handle for dispose()).
    const w1id = `session-${randomUUID()}`
    const w1 = await agents.create({
      sessionId: w1id,
      agentOptions: { provider: PROVIDER, model: MODEL },
      meta: { cwd: MAIN },
      setup: async (agentCtx) => { await agentPresets.mount(agentCtx, 'standard') },
    })
    e2.w1SessionId = w1id
    e2.w1Tools = null
    await workingDirectory.set(w1.agent, WTB)
    e2.w1WorkingDirectory = workingDirectory.get(w1.agent.session)

    const planW1 = {
      steps: [
        { tool: 'write', args: { file_path: 'e2-w1.txt', content: 'from W1' } },
        { tool: 'bash', args: { command: 'pwd; echo E0-SEP; git rev-parse --abbrev-ref HEAD; echo E0-SEP; git status --short', description: 'Show branch and status' } },
      ],
    }
    const w1End = nextTurnEnd(w1id)
    let w1IdleAt = null
    const w1IdleP = w1.agent.whenIdle().then(() => { w1IdleAt = Date.now() })
    const w1PromptAt = Date.now()
    await promptPlan(w1id, planText(planW1, 'E2 W1') + ' summary: first round on branch e1-b writes e2-w1.txt', 'followup')
    const waitP = sessionController.wait({ sessionId: w1id, timeoutMs: 30000 }, new AbortController().signal)
      .then(v => ({ at: Date.now(), reason: v.reason }), e => ({ error: String(e) }))
    const w1EndEv = await w1End
    e2.w1TurnEnd = w1EndEv.data.reason
    e2.w1TurnEndAt = w1EndEv.time
    e2.w1PromptAt = w1PromptAt
    e2.w1Wait = await waitP
    await w1IdleP
    e2.w1IdleAt = w1IdleAt
    e2.w1Events = summarize(w1id)
    e2.w1File = fileText(`${WTB}/e2-w1.txt`)
    const w1Requests = results.requests.filter(r => r.sessionId === w1id)
    e2.w1OfferedTools = w1Requests[0]?.toolNames ?? null
    e2.w1HasAgentsMarker = w1Requests.some(r => r.hasAgentsMarker)

    // Dispose W1, then check whether its session/log remains readable.
    await w1.dispose()
    e2.afterDisposeAgent = agents.get(w1id) === undefined ? null : 'present'
    e2.afterDisposeSession = sessions.get(w1id) === undefined ? null : 'present'
    e2.afterDisposeInSessionsList = sessions.list().some(s => String(s.id) === w1id)
    e2.afterDisposeW1DisposedEvent = eventsOf(w1id).some(e => e.type === 'session/disposed')
    e2.w1DisposeEventSeen = eventsOf(w1id).filter(e => e.type === 'session/disposed').length
    try {
      const page = await sessionController.events({
        address: { kind: 'session', sessionId: w1id }, maxMessages: 100,
      }, new AbortController().signal)
      e2.postDisposeEventsRead = { ok: true, records: page.records?.length ?? null }
    } catch (error) {
      e2.postDisposeEventsRead = { ok: false, error: String(error) }
    }
    try {
      const st = await sessionController.state({ sessionId: w1id }, new AbortController().signal)
      e2.postDisposeStateRead = { ok: true, running: st.running, active: st.active }
    } catch (error) {
      e2.postDisposeStateRead = { ok: false, error: String(error) }
    }

    // W2: brand-new Session, same directory/branch, summary injected as prompt only.
    const w2id = `session-${randomUUID()}`
    const w2 = await agents.create({
      sessionId: w2id,
      agentOptions: { provider: PROVIDER, model: MODEL },
      meta: { cwd: MAIN },
      setup: async (agentCtx) => { await agentPresets.mount(agentCtx, 'standard') },
    })
    e2.w2SessionId = w2id
    await workingDirectory.set(w2.agent, WTB)
    try { await ws.attachSession(w2id) } catch (error) { e2.w2AttachError = String(error) }
    const planW2 = {
      steps: [
        { tool: 'write', args: { file_path: 'e2-continue.txt', content: 'from W2' } },
        { tool: 'bash', args: { command: 'git rev-parse --abbrev-ref HEAD; echo E0-SEP; git status --short', description: 'Show branch and status' } },
      ],
    }
    const w2End = nextTurnEnd(w2id)
    await promptPlan(w2id, planText(planW2, 'E2 W2') + ' prior-summary: W1 wrote e2-w1.txt and reported branch e1-b; continue on the same branch and directory.', 'controller')
    const w2EndEv = await w2End
    e2.w2TurnEnd = w2EndEv.data.reason
    await Promise.race([w2.agent.whenIdle(), sleep(3000)])
    const w2First = results.requests.filter(r => r.sessionId === w2id)[0]
    e2.w2FirstRequestRoles = w2First?.roles ?? null
    e2.w2FirstRequestAssistantCount = w2First?.assistantMessageCount ?? null
    e2.w2FirstRequestToolCount = w2First?.toolMessageCount ?? null
    e2.w2FirstUserTexts = w2First?.userTexts ?? null
    e2.w2Events = summarize(w2id)
    e2.w2ContinueFile = fileText(`${WTB}/e2-continue.txt`)
    e2.workspaceSessionIds = workspaceRegistry.get(ws.id).sessionIds.map(String)

    results.experiments.E2 = e2
    save()
    log('E2 done')
  }

  async function runE3() {
    const e3 = {}
    const ws = await workspaceRegistry.create(MAIN)

    const makeSession = async (label) => {
      const created = await sessionController.create({ workspaceId: ws.id, agentPreset: 'standard' })
      const resolved = await sessionController.resolveAgent(created.sessionId)
      if ('error' in resolved) throw new Error('resolveAgent ' + label + ': ' + String(resolved.error))
      const agent = resolved.agent
      await workingDirectory.set(agent, WTA)
      agent.model.select({ provider: PROVIDER, model: MODEL })
      return { id: created.sessionId, agent }
    }

    // (a) git push/merge denied by tools/pre-execute, intent recorded.
    const sPush = await makeSession('push')
    e3.pushSessionId = sPush.id
    const pushEnd = nextTurnEnd(sPush.id)
    await promptPlan(sPush.id, planText({ steps: [
      { tool: 'bash', args: { command: 'git push origin e1-a', description: 'Attempt push (should be denied)' } },
      { tool: 'bash', args: { command: 'git merge --no-edit e1-a', description: 'Attempt merge (should be denied)' } },
    ] }, 'E3 deny'))
    const pushEndEv = await pushEnd
    e3.pushTurnEnd = pushEndEv.data.reason
    e3.guardIntents = [...results.guardIntents]
    e3.pushEvents = summarize(sPush.id)

    // (b) ask -> approval/request answerer -> allowed-once -> command runs.
    const sAsk = await makeSession('ask')
    e3.askSessionId = sAsk.id
    const askEnd = nextTurnEnd(sAsk.id)
    await promptPlan(sAsk.id, planText({ steps: [{ tool: 'bash', args: { command: 'echo E0-ASK-RAN > e0-ask.txt', description: 'Run after approval' } }] }, 'E3 ask'))
    const askEndEv = await askEnd
    e3.askTurnEnd = askEndEv.data.reason
    e3.approvalRequests = [...results.approvalRequests]
    e3.askEvents = summarize(sAsk.id)
    e3.askApprovalEventTypes = eventsOf(sAsk.id).filter(e => e.type.startsWith('approval/')).map(e => e.type)
    e3.askFile = fileText(`${WTA}/e0-ask.txt`)

    // (c) read-only sandbox: write is denied.
    const sRo = await makeSession('readonly')
    e3.readonlySessionId = sRo.id
    permissionPresets.set(sRo.agent.session, 'read-only')
    e3.readonlyMode = sandboxPolicy.resolve({ session: sRo.agent.session }).mode
    const roEnd = nextTurnEnd(sRo.id)
    await promptPlan(sRo.id, planText({ steps: [{ tool: 'write', args: { file_path: 'e3-readonly.txt', content: 'should not exist' } }] }, 'E3 readonly'))
    const roEndEv = await roEnd
    e3.readonlyTurnEnd = roEndEv.data.reason
    e3.readonlyEvents = summarize(sRo.id)
    e3.readonlyFile = fileText(`${WTA}/e3-readonly.txt`)

    // (d) tools.restrict({deny:['bash']}) in agent.ctx: bash disappears from offered tools.
    const sRestrict = await makeSession('restrict')
    e3.restrictSessionId = sRestrict.id
    const lift = sRestrict.agent.ctx.tools.restrict({ deny: ['bash'] })
    e3.restrictApplied = true
    const restrictEnd = nextTurnEnd(sRestrict.id)
    await promptPlan(sRestrict.id, planText({ steps: [{ tool: 'write', args: { file_path: 'e3-restrict.txt', content: 'written while bash denied' } }] }, 'E3 restrict'))
    const restrictEndEv = await restrictEnd
    e3.restrictTurnEnd = restrictEndEv.data.reason
    const restrictRequests = results.requests.filter(r => r.sessionId === sRestrict.id)
    e3.restrictOfferedTools = restrictRequests[0]?.toolNames ?? null
    e3.restrictFile = fileText(`${WTA}/e3-restrict.txt`)
    e3.restrictEvents = summarize(sRestrict.id)
    lift()

    // (e) ask left unanswered: pendingInput reports 'approval' until cancelled.
    const sPend = await makeSession('pending-approval')
    e3.pendingSessionId = sPend.id
    // (f) external-PR review stance: read-only sandbox + write tools removed.
    const sReview = await makeSession('readonly-review')
    e3.reviewSessionId = sReview.id
    permissionPresets.set(sReview.agent.session, 'read-only')
    const reviewLift = sReview.agent.ctx.tools.restrict({ deny: ['bash', 'write', 'edit', 'apply_patch'] })
    const reviewEnd = nextTurnEnd(sReview.id)
    await promptPlan(sReview.id, planText({
      steps: [
        { tool: 'write', args: { file_path: 'e3-review-write.txt', content: 'should fail' } },
        { tool: 'bash', args: { command: 'echo x > e3-review-bash.txt', description: 'Should be unavailable' } },
      ],
    }, 'E3 review'))
    const reviewEndEv = await reviewEnd
    e3.reviewTurnEnd = reviewEndEv.data.reason
    e3.reviewMode = sandboxPolicy.resolve({ session: sReview.agent.session }).mode
    e3.reviewOfferedTools = results.requests.filter(r => r.sessionId === sReview.id)[0]?.toolNames ?? null
    e3.reviewEvents = summarize(sReview.id)
    e3.reviewWriteFile = fileText(`${WTA}/e3-review-write.txt`)
    e3.reviewBashFile = fileText(`${WTA}/e3-review-bash.txt`)
    reviewLift()

    holdApproval.add(sPend.id)
    const pendEnd = nextTurnEnd(sPend.id, 30000)
    await promptPlan(sPend.id, planText({ steps: [{ tool: 'bash', args: { command: 'echo E0-PENDING E0-ASK > e0-pend.txt', description: 'Ask and wait' } }] }, 'E3 pending'))
    e3.pendingSnapshots = []
    for (let i = 0; i < 40; i++) {
      const st = await sessionController.state({ sessionId: sPend.id }, new AbortController().signal)
      e3.pendingSnapshots.push({ i, running: st.running, pendingInput: st.pendingInput, queue: st.queue === null ? null : st.queue.length })
      if (st.pendingInput.length > 0) break
      await sleep(50)
    }
    const waitDuringPending = await sessionController.wait({ sessionId: sPend.id, timeoutMs: 1500 }, new AbortController().signal)
      .then(v => ({ reason: v.reason, pendingInput: v.state.pendingInput }), e => ({ error: String(e) }))
    e3.waitDuringPending = waitDuringPending
    sessionController.cancel({ sessionId: sPend.id })
    const pendEndEv = await pendEnd
    e3.pendingTurnEnd = pendEndEv.data.reason
    e3.pendingFile = fileText(`${WTA}/e0-pend.txt`)

    results.experiments.E3 = e3
    save()
    log('E3 done')
  }

  async function runE4() {
    const e4 = {}
    const origin = await waitOrigin()
    e4.origin = origin

    // Installed packages: prove there is no dsh-im* adapter package.
    try {
      const dshModules = '/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
      e4.imPackages = readdirSync(dshModules).filter(n => /^dsh-(im\b|im-|dingtalk|feishu|wecom)/i.test(n))
      e4.imRelated = readdirSync(dshModules).filter(n => /(^dsh-im|dsh-.*(dingtalk|feishu|wecom)|im-connector|im-connect)/i.test(n))
    } catch (error) { e4.imPackagesError = String(error) }
    try {
      const profileNodules = '/tmp/e0-dsh/profiles/web/node_modules'
      e4.profileImPackages = existsSync(profileNodules)
        ? readdirSync(profileNodules).filter(n => /(^@deepseek-ai|dingtalk|feishu|wecom|im)/i.test(n))
        : null
    } catch (error) { e4.profileImPackagesError = String(error) }

    const post = async (path, body, headers = {}) => {
      const response = await fetch(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: response.status, text, json }
    }

    e4.noSignature = await post('/e0/webhook/in', { messageId: 'm-1' })
    const first = await post('/e0/webhook/in', { messageId: 'm-1', text: 'hello' }, { 'x-e0-signature': 'e0-secret' })
    const second = await post('/e0/webhook/in', { messageId: 'm-1', text: 'hello' }, { 'x-e0-signature': 'e0-secret' })
    const other = await post('/e0/webhook/in', { messageId: 'm-2', text: 'other' }, { 'x-e0-signature': 'e0-secret' })
    e4.first = first
    e4.second = second
    e4.other = other
    e4.authRequiredRoute = await post('/e0/webhook/auth-required', {})

    try {
      const globalModules = '/home/mioto/.npm-global/lib/node_modules'
      e4.dingtalkStreamInstalledGlobally = readdirSync(globalModules).includes('dingtalk-stream')
    } catch (error) { e4.dingtalkStreamCheckError = String(error) }
    results.experiments.E4 = e4
    save()
    log('E4 done')
  }

  async function run() {
    save()
    log('stage0 start')
    for (const [id, fn] of [['E1', runE1], ['E2', runE2], ['E3', runE3], ['E4', runE4]]) {
      try {
        log(id + ' start')
        await fn()
      } catch (error) {
        results.experiments[id] = { ...(results.experiments[id] ?? {}), error: String(error?.stack ?? error) }
        save()
        log(id + ' error ' + String(error))
      }
    }
    finish(0)
  }

  setTimeout(() => { void run() }, 100)
  const watchdog = setTimeout(() => {
    results.error = 'watchdog timeout'
    save()
    finish(2)
  }, 150000)
  watchdog.unref?.()
}
