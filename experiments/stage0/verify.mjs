// Assert the stage-0 pass criteria against results.json (single source of truth).
import { readFileSync } from 'node:fs'
const results = JSON.parse(readFileSync(new URL('./results.json', import.meta.url), 'utf8'))
const { E1, E2, E3, E4 } = results.experiments
const checks = [
  ['E1 main/AGENTS untouched', E1.mainSameAfter === 'base\n' && E1.mainSameBefore === 'base\n'],
  ['E1 per-worktree writes', E1.wtASame === 'A-from-wt-a' && E1.wtBSame === 'B-from-wt-b'],
  ['E1 sandbox roots follow dir', E1.sandboxRootA.endsWith('/wt-a') && E1.sandboxRootB.endsWith('/wt-b')],
  ['E1 header cwd stays main', E1.headerCwdA === '/tmp/e0-work/main' && E1.headerCwdB === '/tmp/e0-work/main'],
  ['E1 AGENTS.md follows dir', E1.eventsA.toolCalls.some(t => t.text?.includes('AGENTS E1 MARKER'))],
  ['E1 workspace holds both sessions', E1.workspaceSessionIds.includes(E1.sessionA) && E1.workspaceSessionIds.includes(E1.sessionB)],
  ['E1 registering worktree creates no agent/session', E1.agentsBeforeWorktreeWorkspace === E1.agentsAfterWorktreeWorkspace && E1.sessionsBeforeWorktreeWorkspace === E1.sessionsAfterWorktreeWorkspace && E1.worktreeWorkspaceSessionIds.length === 0],
  ['E2 turn/end completed', E2.w1TurnEnd?.kind === 'completed'],
  ['E2 tool callId paired', E2.w1Events.toolCalls.every(t => t.callId && t.callId === t.resultCallId && t.isError === false)],
  ['E2 dispose removes agent+session', E2.afterDisposeAgent === null && E2.afterDisposeSession === null && E2.afterDisposeInSessionsList === false],
  ['E2 logs readable after dispose', E2.postDisposeEventsRead.ok === true],
  ['E2 new session has no reused history', E2.w2FirstRequestAssistantCount === 0 && E2.w2FirstRequestToolCount === 0],
  ['E2 new session continues branch/dir', E2.w2Events.toolCalls.some(t => t.text?.includes('e1-b') && t.text?.includes('e2-w1.txt'))],
  ['E3 guard recorded push+merge intents', E3.guardIntents.map(g => g.command).join('|').includes('git push') && E3.guardIntents.map(g => g.command).join('|').includes('git merge')],
  ['E3 denied calls paired with tool/result', E3.pushEvents.toolCalls.every(t => t.isError === true && t.text?.startsWith('Error: e0-guard') && t.callId === t.resultCallId)],
  ['E3 ask answered via approval/request', E3.askFile === 'E0-ASK-RAN\n' && E3.askApprovalEventTypes.includes('approval/asked') && E3.askApprovalEventTypes.includes('approval/decided')],
  ['E3 read-only sandbox denies write', E3.readonlyMode === 'read-only' && E3.readonlyFile === null && E3.readonlyEvents.toolCalls.every(t => t.isError === true)],
  ['E3 restrict removes bash from offered tools', !E3.restrictOfferedTools.includes('bash') && E3.restrictFile === 'written while bash denied'],
  ['E3 read-only review removes write tools entirely', E3.reviewMode === 'read-only' && ['bash','write','edit','apply_patch'].every(n => !E3.reviewOfferedTools.includes(n)) && E3.reviewWriteFile === null && E3.reviewBashFile === null && E3.reviewEvents.toolCalls.every(t => t.text?.includes('unknown tool'))],
  ['E3 pending approval visible as pendingInput', E3.pendingSnapshots.some(s => s.pendingInput.includes('approval')) && E3.waitDuringPending.reason === 'input-required'],
  ['E4 route rejects bad signature', E4.noSignature.status === 401],
  ['E4 route dedupes repeated messageId', E4.first.json?.duplicate === false && E4.second.json?.duplicate === true && E4.other.json?.seenCount === 2],
  ['E4 route defaults to auth required', E4.authRequiredRoute.status === 401],
  ['E4 host ships no IM package', E4.imPackages.length === 0],
]
let failed = 0
for (const [label, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failed++
}
console.log(`\n${checks.length - failed}/${checks.length} passed`)
process.exit(failed === 0 ? 0 : 1)
