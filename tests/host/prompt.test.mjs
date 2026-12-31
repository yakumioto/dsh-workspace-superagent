import test from 'node:test'
import assert from 'node:assert/strict'
import { APPENDED_RULES, buildWorkerPrompt, buildImPrompt, DEFAULT_PROMPTS, promptFor, renderTemplate } from '../../src/host/core/worker-prompt.ts'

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
  // The default rule text is gone once a custom prompt is set, but the fixed
  // rules below are appended either way (issue #221, issue #223).
  assert.doesNotMatch(prompt, /Do not change project version declarations/)
  // The plugin's own rules are not configuration and survive the override.
  assert.match(prompt, /## Rules the plugin always appends/)
  assert.match(prompt, /A delegated review counts only once it has finished: wait for the subagent/)
})

test('the default worker prompt tells the Worker it is unattended and must decide itself', () => {
  const prompt = DEFAULT_PROMPTS.worker
  assert.match(prompt, /unattended/i)
  assert.match(prompt, /`ask_user_question`/)
  assert.match(prompt, /AGENTS\.md/)
  assert.match(prompt, /docs\/adr/)
  assert.match(prompt, /smallest/i)
  assert.match(prompt, /needs_human/)
  // The former blanket "stop whenever information is missing" line is gone:
  // only what the user alone can supply stops the Run.
  assert.doesNotMatch(prompt, /If information is missing, call `superagent_report` with status "waiting" and describe/)
})

test('the fixed unattended rules are appended even when the operator replaces the prompt', () => {
  const prompt = workerPrompt({ prompts: { worker: 'CUSTOM ONLY' } })
  assert.match(prompt, /CUSTOM ONLY/)
  assert.match(prompt, /## Rules the plugin always appends/)
  // The rule about never waiting for a user survives the override...
  assert.match(prompt, /Never wait for a user/)
  assert.match(prompt, /primary sources/)
  assert.match(prompt, /superagent_report/)
  // ...while the editable default lines are really replaced.
  assert.doesNotMatch(prompt, /Commit your changes on the current branch/)
})

test('every unattended Run prompt carries the fixed rules, and the IM prompt does not', () => {
  // Every purpose a Run can have, each with its prompt replaced, so only the
  // fixed section can carry the rules (issue #221).
  const prompts = Object.fromEntries(
    ['worker', 'review', 'triage', 'task', 'release', 'epic'].map(key => [key, `CUSTOM ${key}`]),
  )
  const purposes = [
    { name: 'work', extra: {} },
    { name: 'review', extra: { review: true } },
    { name: 'triage', extra: { triage: true } },
    { name: 'task', extra: { task: true, taskInstruction: 'do it' } },
    { name: 'release', extra: { release: { taskId: 'r1', currentVersion: '1.0.0', targetVersion: '1.1.0', targetTag: 'v1.1.0' } } },
    { name: 'epic', extra: { epic: { number: 5, branch: 'agent/issue-5', state: 'open', subs: [] } } },
  ]
  for (const { name, extra } of purposes) {
    assert.match(workerPrompt({ prompts, ...extra }), /## Rules the plugin always appends/, `${name} prompt carries the fixed rules`)
  }
  // An IM conversation is attended: no fixed rules block there.
  assert.doesNotMatch(buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }, {}), /## Rules the plugin always appends/)
})

test('default worker prompt reviews before it publishes', () => {
  // Issue #223: the round must finish its self-review (including a delegated
  // one) before a branch is pushed or a pull request exists.
  const text = DEFAULT_PROMPTS.worker
  const reviewAt = text.indexOf('self-review it')
  const pushAt = text.indexOf('push it')
  assert.ok(reviewAt >= 0 && pushAt > reviewAt, 'the order sends review before push')
  assert.match(text, /wait for its conclusion/)
  assert.match(text, /A pull request must never appear on the remote while the review of this round is still running/)
  assert.doesNotMatch(text, /push it and open a pull request before reporting success/)
})

test('default prompts forbid reporting success while a started subagent still works', () => {
  const prompt = workerPrompt()
  assert.ok(prompt.includes(APPENDED_RULES.worker[0]), 'the default worker prompt carries the appended rule')
  assert.match(prompt, /wait for the subagent, read its conclusion and handle its findings/)
  assert.match(prompt, /still working is recorded unverified/)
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

test('default worker prompt leaves version changes to release tasks', () => {
  assert.doesNotMatch(DEFAULT_PROMPTS.worker, /VERSION/)
  assert.match(DEFAULT_PROMPTS.worker, /Do not change project version declarations during ordinary development/)
  assert.match(DEFAULT_PROMPTS.worker, /release task/)
  const prompt = workerPrompt({ binding: { project: { repository: 'o/r' }, policy: { baseBranch: 'main', release: false } } })
  assert.match(prompt, /release task/) // prompts are configuration, not gated on policy
})

test('default prompts require Conventional Commits for commits and PR titles', () => {
  for (const key of ['worker', 'release', 'task']) {
    assert.match(DEFAULT_PROMPTS[key], /Conventional Commit/, key)
    assert.match(DEFAULT_PROMPTS[key], /feat, fix, docs, chore, refactor, perf, test, build, ci, style, revert/, key)
    assert.match(DEFAULT_PROMPTS[key], /BREAKING CHANGE:/, key)
    assert.match(DEFAULT_PROMPTS[key], /superagent_create_pr/, key)
  }
  const worker = workerPrompt({})
  assert.match(worker, /Conventional Commit/)
  const release = workerPrompt({ release: { taskId: 'r', currentVersion: '0.1.0', targetVersion: '0.2.0', targetTag: 'v0.2.0' } })
  assert.match(release, /Conventional Commit/)
  const task = workerPrompt({ task: true, taskInstruction: 'do it' })
  assert.match(task, /Conventional Commit/)
})

test('default worker prompt makes a PR on the Run branch mandatory before reporting success', () => {
  assert.match(DEFAULT_PROMPTS.worker, /every work Run MUST end with a pull request\/MR on its branch/i)
  assert.match(DEFAULT_PROMPTS.worker, /unverified/)
  assert.match(DEFAULT_PROMPTS.worker, /needs_human/)
})

test('release prompt carries the frozen target, the AGENTS.md instruction and the no-tag rule', () => {
  const release = { taskId: 'release-1', currentVersion: '0.37.0', targetVersion: '0.38.0', targetTag: 'v0.38.0', currentTag: 'v0.37.0' }
  const prompt = workerPrompt({ release })
  assert.match(prompt, /Release current version: 0\.37\.0/)
  assert.match(prompt, /Target version: 0\.38\.0/)
  assert.match(prompt, /Target tag: v0\.38\.0/)
  assert.match(prompt, /AGENTS\.md/)
  assert.match(prompt, /Do not calculate or change the target version/)
  assert.match(prompt, /Do not create a tag or Release/)
  assert.match(DEFAULT_PROMPTS.release, /AGENTS\.md/)
  assert.doesNotMatch(DEFAULT_PROMPTS.release, /VERSION/)
  assert.match(DEFAULT_PROMPTS.release, /superagent:release-notes:start/)
  assert.match(DEFAULT_PROMPTS.release, /superagent:release-notes:end/)
  assert.match(DEFAULT_PROMPTS.release, /new features \/ improvements \/ bug fixes \/ other changes/)
  assert.match(DEFAULT_PROMPTS.release, /Full Changelog/)
  assert.match(DEFAULT_PROMPTS.release, /\[中文\]\(#cn-\{targetTag\}\) \| \[English\]\(#en-\{targetTag\}\)/)
  assert.match(DEFAULT_PROMPTS.release, /chore\(release\)/)
  assert.match(DEFAULT_PROMPTS.release, /not on copied commit titles/)
  assert.match(prompt, /superagent:release-notes:start/)
  assert.match(prompt, /\[中文\]\(#cn-v0\.38\.0\) \| \[English\]\(#en-v0\.38\.0\)/)
  assert.match(prompt, /https:\/\/github\.com\/o\/r\/compare\/v0\.37\.0\.\.\.v0\.38\.0/)
  const firstRelease = workerPrompt({ release: { taskId: 'release-1', currentVersion: '0.0.0', targetVersion: '0.1.0', targetTag: 'v0.1.0' }, binding: { project: { repository: 'o/r', host: 'gitea.example' }, policy: { baseBranch: 'main' } } })
  assert.match(firstRelease, /https:\/\/gitea\.example\/o\/r\/commits\/v0\.1\.0/)
  const unmatched = workerPrompt({ release, prompts: { release: 'RELEASE {repository} {baseBranch} {branch}' } })
  assert.match(unmatched, /RELEASE o\/r main agent\/issue-1/)

  // A repair Run repairs the existing version PR and never opens a new one;
  // an ordinary version PR Run opens the PR.
  const repair = workerPrompt({ release: { ...release, versionPrNumber: 41 }, releaseRepair: true })
  assert.match(repair, /repairs the failing CI of the existing version PR #41/)
  assert.match(repair, /superagent_push/)
  assert.match(repair, /Do not open a new PR/)
  assert.doesNotMatch(prompt, /Do not open a new PR/)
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

test('default im prompt restates a development request and waits for confirmation before creating or updating an Issue', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'add a dark mode', ref: 'r1',
  })
  assert.match(DEFAULT_PROMPTS.im, /in your own words/i)
  assert.match(DEFAULT_PROMPTS.im, /what you believe (the )?user('s)? goal is/i)
  assert.match(DEFAULT_PROMPTS.im, /what problem (the user is|they are) trying to solve/i)
  assert.match(DEFAULT_PROMPTS.im, /wait for the user to confirm/i)
  assert.match(DEFAULT_PROMPTS.im, /restate/i)
  assert.match(DEFAULT_PROMPTS.im, /user confirms/i)
  assert.match(DEFAULT_PROMPTS.im, /superagent_update_issue/)
  assert.match(DEFAULT_PROMPTS.im, /accurately and completely/i)
  assert.match(DEFAULT_PROMPTS.im, /do not restate plain questions/i)
  assert.match(DEFAULT_PROMPTS.im, /already confirmed/i)
  assert.match(p, /in your own words/i)
})

test('im prompt has no configured task repository list: a task is not limited by repository', () => {
  const message = {
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }
  const p = buildImPrompt(message, {})
  assert.doesNotMatch(p, /## Task repositories/)
  assert.doesNotMatch(p, /configured workspace/)
  assert.match(DEFAULT_PROMPTS.im, /superagent_start_task\(instruction\)/)
  assert.match(DEFAULT_PROMPTS.im, /not limited by project or git repository/)
  assert.doesNotMatch(DEFAULT_PROMPTS.im, /configured workspace/)
})

test('task prompt says the task Session runs in this workspace and is not limited to a repository', () => {
  assert.match(DEFAULT_PROMPTS.task, /one-off task started from an IM conversation in this workspace/)
  assert.doesNotMatch(DEFAULT_PROMPTS.task, /another workspace/)
  assert.doesNotMatch(DEFAULT_PROMPTS.task, /targets the repository above/)
  assert.match(DEFAULT_PROMPTS.task, /not limited to this project or to any git repository/)
})

test('im prompt uses the configured template', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }, { im: 'REPLY {sender} in {conversationId} via {replyTargetRef}' })
  assert.match(p, /REPLY u1 in cid via r1/)
})

test('im prompt uses prompts.im or falls back to the default', () => {
  const message = {
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'hi', ref: 'r1',
  }
  assert.equal(promptFor({}, 'im'), DEFAULT_PROMPTS.im)
  assert.match(buildImPrompt(message, { im: 'NEW {text}' }), /NEW hi/)
  assert.match(buildImPrompt(message, {}), /answer questions, clarify, and create Issues/)
})

test('im prompt carries only the current message: no plugin-recorded history block', () => {
  const p = buildImPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1' }, text: 'follow up', ref: 'r2',
  }, {}, { base: { ok: true, baseBranch: 'main', commit: 'b'.repeat(40), workspacePath: '/repo' } })
  assert.match(p, /follow up/)
  assert.doesNotMatch(p, /Recent conversation/i)
  assert.match(p, /long-lived Session/i)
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

test('default review prompt requires a PR-visible conclusion for every review, not only when issues are found', () => {
  assert.match(DEFAULT_PROMPTS.review, /whether or not you find issues/)
  assert.match(DEFAULT_PROMPTS.review, /review-conclusion comment/)
  assert.match(DEFAULT_PROMPTS.review, /superagent_report/)
  const prompt = workerPrompt({ review: true })
  assert.match(prompt, /whether or not you find issues/)
})

test('an Epic turn uses its own prompt and carries the Epic section', () => {
  const epic = {
    epicId: 'e1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|215', number: 215,
    repository: 'o/r', branch: 'agent/issue-215', baseBranch: 'main',
    state: 'running', sessionId: 's1',
    subs: [{ subId: 'sub-01', key: '01', title: 'Extract the store', body: '', dependsOn: [], state: 'awaiting_review', attempts: 1, number: 216, prNumber: 7 }],
  }
  const prompt = workerPrompt({ epic })
  assert.match(prompt, /## Epic/)
  assert.match(prompt, /Epic Issue: #215 on branch `agent\/issue-215` \(base `main`\)/)
  assert.match(prompt, /- next: /)
  // The Epic turn must not inherit the work prompt's "open a PR on this branch" rule.
  assert.match(prompt, /superagent_epic_plan/)
  assert.match(prompt, /superagent_report/)
})

test('a sub Run carries the sub section and names the Epic branch as its PR target', () => {
  const epic = {
    epicId: 'e1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|215', number: 215,
    repository: 'o/r', branch: 'agent/issue-215', baseBranch: 'main', state: 'running', sessionId: 's1',
    subs: [{ subId: 'sub-01', key: '01', title: 'Extract the store', body: '', dependsOn: [], state: 'running', attempts: 0, number: 216 }],
  }
  const prompt = workerPrompt({ epicSub: { epic, sub: epic.subs[0] } })
  assert.match(prompt, /agent\/issue-215/)
  assert.match(prompt, /superagent_create_pr/)
})

test('the default epic prompt forbids merging the Epic branch into the base branch', () => {
  assert.match(DEFAULT_PROMPTS.epic, /never merge/i)
  assert.match(DEFAULT_PROMPTS.epic, /base branch/)
  assert.match(DEFAULT_PROMPTS.epic, /superagent_report/)
})
