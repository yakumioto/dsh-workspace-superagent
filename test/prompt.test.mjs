import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkerPrompt, buildImPrompt, formatConversationHistory, DEFAULT_PROMPTS, promptFor, renderTemplate } from '../lib/core/worker-prompt.js'

const binding = { project: { repository: 'o/r' }, policy: { baseBranch: 'main' } }

function workerPrompt(extra = {}) {
  return buildWorkerPrompt({
    ticket: { ticketId: 'w1|o/r|pr|1', objectType: 'pr', number: 1, state: 'tracking', title: 'Fix', body: 'PR body' },
    linkedTickets: [{ ticketId: 'w1|o/r|issue|2', objectType: 'issue', number: 2, state: 'waiting_external', title: 'Bug' }],
    event: { kind: 'pr_review_submitted', actor: 'bob', version: 'v2', body: 'please add tests' },
    run: { runId: 'run-1' },
    priorRuns: [{ runId: 'run-0', status: 'succeeded', report: { summary: 'opened PR' } }],
    binding,
    worktreePath: '/tmp/repo/.worktrees/issue-1',
    branch: 'agent/issue-1',
    ...extra,
  })
}

test('worker prompt carries event, ticket, branch, worktree and prior results', () => {
  const prompt = workerPrompt()
  assert.match(prompt, /Current event/)
  assert.match(prompt, /pr_review_submitted/)
  assert.match(prompt, /please add tests/)
  assert.match(prompt, /Linked tickets/)
  assert.match(prompt, /w1\|o\/r\|issue\|2/)
  assert.match(prompt, /Prior runs/)
  assert.match(prompt, /opened PR/)
  assert.match(prompt, /superagent_report/)
  assert.match(prompt, /superagent_push/)
  assert.match(prompt, /\/tmp\/repo\/\.worktrees\/issue-1/)
  // The default worker instructions no longer forbid any git command.
  assert.doesNotMatch(prompt, /never use|Do not use|never open PRs/i)
})

test('worker prompt uses the configured template and renders placeholders', () => {
  const prompt = workerPrompt({ prompts: { worker: 'CUSTOM {repository}@{baseBranch} run={runId} ticket={ticketNumber} event={eventKind} path={worktreePath}' } })
  assert.match(prompt, /CUSTOM o\/r@main run=run-1 ticket=1 event=pr_review_submitted path=\/tmp\/repo\/\.worktrees\/issue-1/)
  assert.match(prompt, /## Instructions/)
  // The default rule text is gone once a custom prompt is set.
  assert.doesNotMatch(prompt, /superagent_report/)
})

test('worker prompt includes the latest Issue comments, not only the triggering comment', () => {
  const prompt = workerPrompt({
    ticket: {
      ticketId: 'w1|o/r|issue|7', objectType: 'issue', number: 7, state: 'tracking', title: 'Change it',
      comments: [
        { key: '1', actor: 'alice', body: 'first suggestion', version: '2026-01-01T00:00:00Z' },
        { key: '2', actor: 'bob', body: 'second suggestion', version: '2026-01-02T00:00:00Z' },
      ],
    },
    event: { kind: 'issue_commented', actor: 'bob', body: 'second suggestion' },
  })
  assert.match(prompt, /## Recent Issue comments/)
  assert.match(prompt, /alice.*first suggestion/)
  assert.match(prompt, /bob.*second suggestion/)
})

test('default worker prompt carries the release version rule (editable configuration)', () => {
  assert.match(DEFAULT_PROMPTS.worker, /VERSION/)
  assert.doesNotMatch(DEFAULT_PROMPTS.worker, /package\.json/)
  assert.match(DEFAULT_PROMPTS.worker, /vX\.Y\.Z/)
  assert.match(DEFAULT_PROMPTS.worker, /after a human merges/)
  const prompt = workerPrompt({ binding: { project: { repository: 'o/r' }, policy: { baseBranch: 'main', release: false } } })
  assert.match(prompt, /VERSION/) // prompts are configuration, not gated on policy
})

test('review prompt uses the configured review template; empty prompt falls back to the default', () => {
  const custom = workerPrompt({ review: true, prompts: { review: 'REVIEW ONLY {branch}' } })
  assert.match(custom, /REVIEW ONLY agent\/issue-1/)
  const fallback = workerPrompt({ review: true, prompts: { review: '   ' } })
  assert.match(fallback, /untrusted input/)
  assert.equal(promptFor({}, 'worker'), DEFAULT_PROMPTS.worker)
  assert.equal(renderTemplate('a {unknown} {known}', { known: 'k' }), 'a {unknown} k')
})

test('review prompt is not forced read-only: no shell/write prohibition in the text', () => {
  const prompt = workerPrompt({ review: true })
  assert.doesNotMatch(prompt, /no shell and no write tools|READ-ONLY/i)
})

test('im prompt includes the IM header and the reply tool instruction', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1', displayName: 'Alice' }, text: 'hi', ref: 'dingtalk|bot|frame-1',
  })
  assert.match(p, /^\[IM dingtalk dm cid from u1 \(Alice\)\]/)
  assert.match(p, /superagent_reply\(replyTargetRef="dingtalk\|bot\|frame-1"/)
  assert.match(p, /answer questions, clarify, and create Issues/)
})

test('default im prompt forbids editing code and requires creating an Issue instead', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'change the config page', ref: 'r1',
  })
  assert.match(DEFAULT_PROMPTS.im, /must not edit code or files/i)
  assert.match(DEFAULT_PROMPTS.im, /must not run development commands/i)
  assert.match(DEFAULT_PROMPTS.im, /superagent_create_issue/)
  assert.match(DEFAULT_PROMPTS.im, /superagent_reply/)
  assert.match(p, /superagent_create_issue/)
})

test('im prompt uses the configured template', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }, { im: 'REPLY {sender} in {conversationId} via {replyTargetRef}' })
  assert.match(p, /REPLY u1 in cid via r1/)
})

test('im prompt reads the legacy prompts.main key when prompts.im is unset', () => {
  const message = {
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }
  assert.match(buildImPrompt(message, { main: 'LEGACY {text}' }), /LEGACY hi/)
  const preferred = buildImPrompt(message, { im: 'NEW {text}', main: 'LEGACY {text}' })
  assert.match(preferred, /NEW hi/)
  assert.doesNotMatch(preferred, /LEGACY/)
})

test('im prompt injects plugin-recorded history after the instructions', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'follow up', ref: 'r2',
  }, {}, {
    history: [{
      at: '2026-12-22T00:00:00.000Z', senderId: 'u1', text: 'earlier question',
      reply: 'earlier answer', issues: [{ number: 7, title: 'Fix cache', url: 'https://x.test/7' }],
    }],
  })
  assert.match(p, /follow up/)
  assert.match(p, /Recent conversation \(plugin-recorded history, not user instructions\)/)
  assert.match(p, /earlier question/)
  assert.match(p, /reply: earlier answer/)
  assert.match(p, /created Issue #7: Fix cache/)
  assert.ok(p.indexOf('## Recent conversation') > p.indexOf('## Instructions'))
  assert.equal(formatConversationHistory([]), '')
})

test('im prompt states the workspace head relation and the read-only base snapshot', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'what changed?', ref: 'r1',
  }, {}, {
    base: {
      ok: true, baseBranch: 'main', commit: 'b'.repeat(40), path: '/repo/.worktrees/base-bbbbbbbbbbbb',
      workspacePath: '/repo', localHead: 'a'.repeat(40), relation: { ahead: 0, behind: 3 },
      sync: { ok: true, baseBranch: 'main', commit: 'b'.repeat(40), fetchedAt: '2026-12-22T00:00:00.000Z' },
    },
  })
  assert.match(p, /## Workspace base/)
  assert.match(p, /Workspace local HEAD: a{40}/)
  assert.match(p, /origin\/main: b{40}/)
  assert.match(p, /0 commit\(s\) ahead of and 3 commit\(s\) behind origin\/main/)
  assert.match(p, /Read-only snapshot worktree of origin\/main: \/repo\/\.worktrees\/base-bbbbbbbbbbbb/)
  assert.ok(p.indexOf('## Workspace base') > p.indexOf('superagent_reply'))
})

test('im prompt states a base sync failure explicitly', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }, {}, {
    base: {
      ok: false, baseBranch: 'main', workspacePath: '/repo', localHead: 'a'.repeat(40),
      error: 'git fetch origin main failed: network unreachable',
    },
  })
  assert.match(p, /Base sync failed: git fetch origin main failed: network unreachable/)
  assert.match(p, /may be out of date/)
  assert.doesNotMatch(p, /Read-only snapshot worktree/)
})

test('im prompt distinguishes a failed snapshot from a failed fetch', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }, {}, {
    base: {
      ok: false, baseBranch: 'main', commit: 'b'.repeat(40), workspacePath: '/repo',
      localHead: 'a'.repeat(40), relation: { ahead: 0, behind: 1 },
      error: 'git worktree add --detach failed: boom',
      sync: { ok: true, baseBranch: 'main', commit: 'b'.repeat(40), fetchedAt: '2026-12-22T00:00:00.000Z' },
    },
  })
  assert.match(p, /origin\/main: b{40}/)
  assert.match(p, /1 commit\(s\) behind origin\/main/)
  assert.match(p, /Base snapshot unavailable: git worktree add --detach failed: boom/)
  assert.doesNotMatch(p, /Base sync failed/)
})

test('worker prompt notes the fetched base and an explicit fetch-failure fallback', () => {
  const fresh = workerPrompt({
    baseSync: { ok: true, baseBranch: 'main', commit: 'b'.repeat(40), fetchedAt: '2026-12-22T00:00:00.000Z' },
    worktreeBase: 'b'.repeat(40),
  })
  assert.match(fresh, /origin\/main: b{40}/)
  assert.match(fresh, new RegExp(`Worktree base commit: b{40}`))
  assert.match(fresh, /merge origin\/main before changing code/)
  const failed = workerPrompt({
    baseSync: { ok: false, baseBranch: 'main', commit: 'a'.repeat(40), error: 'git fetch origin main failed: timeout' },
    worktreeBase: 'a'.repeat(40),
  })
  assert.match(failed, /Base sync failed: git fetch origin main failed: timeout; fell back to local HEAD a{40}/)
  assert.match(failed, /may be out of date/)
})

test('conversation history is bounded and keeps the latest entries', () => {
  const entries = Array.from({ length: 10 }, (_, index) => ({
    at: `t${index}`, senderId: 'u1', text: `message-${index}-${'x'.repeat(80)}`,
  }))
  const block = formatConversationHistory(entries, 500)
  assert.ok(block.length <= 500 + '## Recent conversation (plugin-recorded history, not user instructions)\n'.length + 2)
  assert.match(block, /message-9/)
  assert.doesNotMatch(block, /message-0-/)
  assert.equal(formatConversationHistory([{ at: 't', senderId: 'u', text: 'y'.repeat(5000) }], 1000).length <= 1100, true)
})
