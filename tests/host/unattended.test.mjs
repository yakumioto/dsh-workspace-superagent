import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionRegistry } from '../../src/host/core/session-registry.ts'
import {
  createUnattendedAnswerer, answerUnattendedQuestions, UNATTENDED_QUESTION_REPLY,
} from '../../src/host/core/unattended.ts'

const binding = { workspaceId: 'w1', workspacePath: '/repo', project: { repository: 'o/r' } }

/** A registry holding the three kinds of plugin-owned Session at once. */
function sessionsWith({ run, inboundKey }) {
  const sessions = createSessionRegistry()
  if (run) sessions.add('s-run', { binding, run: { runId: run } })
  if (inboundKey) sessions.add('s-im', { binding, inboundKey })
  return sessions
}

/** A `next` that records whether the question fell through to another answerer. */
function nextSpy(answer = { answers: [{ id: 'q1', selected: ['a real user answer'] }] }) {
  const calls = []
  const next = (...args) => { calls.push(args); return Promise.resolve(answer) }
  return { next, calls }
}

const question = { id: 'q1', question: 'Which cache should this use?', options: [{ label: 'A' }, { label: 'B' }] }

test('an unattended Run gets a fixed answer instead of waiting for the user', async () => {
  const sessions = sessionsWith({ run: 'run-1' })
  const logged = []
  const answerer = createUnattendedAnswerer({ sessions, log: line => logged.push(line) })
  const { next, calls } = nextSpy()

  const answer = await answerer({ agent: { id: 's-run' }, questions: [question] }, next)

  // The question never reaches an answerer that would wait for a human.
  assert.equal(calls.length, 0)
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: [], custom: UNATTENDED_QUESTION_REPLY }] })
  // It is recorded, so an operator can see the Worker tried to ask.
  assert.equal(logged.length, 1)
  assert.match(logged[0], /unattended question/)
  assert.match(logged[0], /s-run/)
})

test('the fixed answer never picks an option and never approves anything', () => {
  const answer = answerUnattendedQuestions([question, { id: 'q2', question: 'Approve this plan?' }, { id: 'q3', question: 'x' }])
  assert.deepEqual(answer.answers.map(item => item.id), ['q1', 'q2', 'q3'])
  for (const item of answer.answers) {
    assert.deepEqual(item.selected, [])
    assert.equal(item.custom, UNATTENDED_QUESTION_REPLY)
  }
  assert.match(UNATTENDED_QUESTION_REPLY, /superagent_report/)
  assert.match(UNATTENDED_QUESTION_REPLY, /needs_human/)
})

test('an IM conversation keeps its own confirm flow: its question is not answered by the plugin', async () => {
  const sessions = sessionsWith({ inboundKey: 'dingtalk|b1|m1' })
  const answerer = createUnattendedAnswerer({ sessions, log: () => {} })
  const { next, calls } = nextSpy()

  const answer = await answerer({ agent: { id: 's-im' }, questions: [question] }, next)

  assert.equal(calls.length, 1)
  assert.deepEqual(answer.answers[0].selected, ['a real user answer'])
})

test('a question the plugin does not own is left to the other answerers', async () => {
  const sessions = sessionsWith({ run: 'run-1' })
  const answerer = createUnattendedAnswerer({ sessions, log: () => {} })

  for (const request of [{ agent: { id: 'a-user-gui-session' }, questions: [question] }, { questions: [question] }]) {
    const { next, calls } = nextSpy()
    const answer = await answerer(request, next)
    assert.equal(calls.length, 1)
    assert.deepEqual(answer.answers[0].selected, ['a real user answer'])
  }
})

test('an empty question batch is not claimed', async () => {
  const answerer = createUnattendedAnswerer({ sessions: sessionsWith({ run: 'run-1' }), log: () => {} })
  const { next, calls } = nextSpy()
  await answerer({ agent: { id: 's-run' }, questions: [] }, next)
  assert.equal(calls.length, 1)
})
