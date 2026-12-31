// The Worker's platform tools: creating the Run's PR, pushing its branch and
// posting one comment — plus the CallIntent ledger that makes each of them
// idempotent.
//
// A write is recorded as an intent before it is attempted, so a retried tool
// call replays the confirmed receipt instead of writing twice, and an unknown
// outcome parks the Ticket for a human instead of risking a duplicate.
import { redact } from '../../util/redact.ts'
import { shortHash } from '../../util/ids.ts'
import { withClosingReference } from '../readiness.ts'
import { CONVENTIONAL_TYPES, validateConventionalCommit } from '../conventional-commit.ts'
import type { CallIntent, Run, Ticket } from '../records.ts'
import type { ForgePort, PrFacts, PrSummary } from '../../forge/index.ts'
import type {
  CommentOutcome, PrCreation, PushOutcome, RunnerBinding, RunnerPrLink, RunnerScope,
} from './types.ts'
import { messageOf } from './types.ts'
import {
  assertReleaseTaskActive, headOf, ledgerOf, proxiedRun, releaseTaskOf, remoteHead, runIdOfSession,
  worktreePathFor,
} from './scope.ts'
import { linkPrForRun, markNeedsHuman } from './report.ts'

/** The PR identity a creation receipt proves, as the ledger keeps it. */
type PrReceipt = Pick<PrCreation, 'number' | 'prNumber' | 'url' | 'headSha'>

/** Everything `createPrWithIntent` needs about the PR it is about to create. */
export interface CreatePrIntentInput {
  ticket: Ticket | null | undefined
  run: Run
  binding: RunnerBinding
  title: string
  body: string
  base: string
  branch: string
  forge: ForgePort
  headSha?: string
}

/**
 * The update a release Run's own push records on its Release task: the version
 * PR commit the ownership check accepts, plus the head of the PR it updates.
 */
async function recordReleasePush(scope: RunnerScope, run: Run, headSha: string | undefined): Promise<void> {
  const { repo } = scope
  const release = releaseTaskOf(repo, run)
  if (!release || !headSha || release.state === 'cancelled') return
  await repo.releaseTasks.put(release.taskId, {
    ...release, versionPrAuthorizedHead: headSha, updatedAt: new Date().toISOString(),
  })
}

export async function createPrWithIntent(scope: RunnerScope, {
  ticket, run, binding, title, body, base, branch, forge, headSha,
}: CreatePrIntentInput): Promise<PrCreation> {
  const { repo } = scope
  if (!branch) throw new Error('superagent_create_pr: run has no branch')
  assertReleaseTaskActive(repo, run, 'superagent_create_pr')
  // Intent first: the CallIntent receipt is the plugin tool's provenance record
  // (a PR opened with gh pr create is attributed by its Run branch).
  const callId = `pr:${run.runId}:${shortHash(branch + title)}`
  const calls = ledgerOf(repo)
  const existing = calls.get(callId)
  if (existing?.status === 'confirmed' && existing.receipt?.prNumber) {
    // The tool was retried: the ledger already proves this PR. Return the same
    // PR instead of creating a second one.
    return existing.receipt
  }
  const expectedHeadSha = headSha ?? await headOf(scope, binding, run)
  const repository = binding.project.repository
  const intent: CallIntent = {
    callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_create_pr',
    argumentsDigest: shortHash(JSON.stringify({ title, body, base })),
    expectedExternal: {
      repository, branch, base, headSha: expectedHeadSha,
      ...(run.purpose === 'release' && run.releaseTaskId ? { releaseTaskId: run.releaseTaskId } : {}),
    },
    status: 'intent', createdAt: new Date().toISOString(),
  }
  await calls.put(callId, intent)
  // A PR found on the branch is only accepted as our own creation when its head
  // commit, base and repository match this Run's intent; a same-named branch PR
  // from elsewhere is never claimed by branch name alone.
  const matchesIntent = (pr: PrSummary | null | undefined): boolean => {
    if (!pr || !pr.number) return false
    if (pr.headRefName !== undefined && pr.headRefName !== branch) return false
    if (pr.baseRefName !== undefined && pr.baseRefName !== base) return false
    if (pr.repository !== undefined && pr.repository !== repository) return false
    if (expectedHeadSha) {
      if (pr.headRefOid === undefined) return run.purpose !== 'release'
      if (pr.headRefOid !== expectedHeadSha) return false
    } else if (run.purpose === 'release') return false
    return true
  }
  let result: PrReceipt
  try {
    // Before creating, reconcile: a previous attempt may have created the PR
    // but lost the receipt.
    const found = await forge.findPrForBranch(repository, branch).catch(() => [])
    const candidate = (found ?? []).find(pr => String(pr.state ?? 'open').toLowerCase() === 'open')
    if (candidate && matchesIntent(candidate)) {
      result = { number: candidate.number, url: candidate.url, headSha: candidate.headRefOid }
    } else if (candidate) {
      throw new Error(`an open PR #${candidate.number} on ${branch} does not match this Run's creation intent`)
    } else {
      assertReleaseTaskActive(repo, run, 'superagent_create_pr')
      const push = await proxiedRun(scope, binding)(['git', 'push', 'origin', branch], { cwd: worktreePathFor(scope, run) })
      if (push.code !== 0) throw new Error(`push failed: ${redact(push.stderr.trim()).slice(0, 300)}`)
      assertReleaseTaskActive(repo, run, 'superagent_create_pr')
      // The PR body carries the closing keyword so the platform closes the
      // Issue when a human merges (the plugin never closes it itself).
      const prBody = ticket?.objectType === 'issue' ? withClosingReference(body, ticket.number, binding.project.repository) : body
      result = await forge.createPr(repository, { head: branch, base, title, body: prBody })
      if (result?.headSha && expectedHeadSha && result.headSha !== expectedHeadSha) {
        throw new Error(`the created PR head ${result.headSha} does not match the Run head ${expectedHeadSha}`)
      }
    }
  } catch (error) {
    await calls.put(callId, { ...intent, status: 'unknown', lastError: redact(messageOf(error)) })
    // Check whether the platform actually created it (receipt lost case).
    const again = (await forge.findPrForBranch(repository, branch).catch(() => [])).find(pr => matchesIntent(pr))
    if (again) {
      result = { number: again.number, url: again.url, headSha: again.headRefOid }
    } else {
      // Neither the response nor the platform shows a PR matching this intent:
      // the outcome is unknown, so a human must check before anything retries
      // (AT-06).
      await markNeedsHuman(scope, binding, ticket, 'PR creation outcome is unknown; check the platform before retrying')
      throw error
    }
  }
  assertReleaseTaskActive(repo, run, 'superagent_create_pr')
  await calls.put(callId, {
    ...intent, status: 'confirmed',
    receipt: { prNumber: result.number, url: result.url, headSha: result.headSha, repository, branch, base },
  })
  const release = releaseTaskOf(repo, run)
  if (release && result.headSha && !release.versionPrHeadSha) {
    await repo.releaseTasks.put(release.taskId, {
      ...release, versionPrHeadSha: result.headSha, updatedAt: new Date().toISOString(),
    })
  }
  // The ledger names the PR `prNumber`, the platform answer `number`: either is
  // the one the PR Ticket is keyed by.
  const number = result.number ?? result.prNumber
  if (number === undefined) throw new Error('superagent_create_pr: the confirmed receipt names no PR')
  await linkPrForRun(scope, {
    binding, ticket, run,
    pr: { number, url: result.url, headSha: result.headSha, title },
  } satisfies RunnerPrLink)
  return result
}

/** Tool: create the PR for this Run (intent ledger first; source of truth). */
export async function createPrFromWorker(
  scope: RunnerScope,
  sessionId: string,
  { title, body, base }: { title: string, body: string, base?: string },
): Promise<PrCreation> {
  const { repo, forgeFor } = scope
  const run = repo.runOf(runIdOfSession(scope, sessionId, 'superagent_create_pr'))
  if (!run) throw new Error('superagent_create_pr: run missing')
  const binding = repo.bindingOf(run.workspaceId)
  if (!binding) throw new Error('superagent_create_pr: workspace binding missing')
  const branch = run.branch
  const ticket = repo.tickets.get(run.ticketId)
  const forge = forgeFor(binding)
  // A sub Issue's PR must target its Epic branch: that is what makes "merged
  // into the Epic" a fact the plugin can check instead of a promise the Worker
  // made in a prompt (ADR 0036 §5).
  const subEpic = run.purpose === 'work' ? repo.epicOfSubTicket(run.workspaceId, run.ticketId) : null
  const epicBase = subEpic?.branch
  if (epicBase && base !== undefined && base !== null && String(base) !== epicBase) {
    throw new Error(`superagent_create_pr: a sub Issue of Epic #${subEpic.number} must target the Epic branch ${epicBase}, not ${String(base)}`)
  }
  const targetBase = epicBase ?? base ?? binding.policy.baseBranch
  if (run.purpose === 'release' && run.repair) {
    // A repair Run fixes the existing version PR: never create a second PR.
    const release = releaseTaskOf(repo, run)
    if (!release || release.versionPrNumber === undefined) {
      throw new Error('superagent_create_pr: a repair Run has no existing version PR to update')
    }
    const existing: PrFacts | null = typeof forge.viewPr === 'function'
      ? await forge.viewPr(binding.project.repository, release.versionPrNumber).catch(() => null)
      : null
    const state = String(existing?.state ?? '').toLowerCase()
    if (!existing || existing.merged === true || !['open', 'opened'].includes(state)) {
      throw new Error(`superagent_create_pr: the version PR #${release.versionPrNumber} is not open`)
    }
    if (existing.headRefName !== undefined && existing.headRefName !== branch) {
      throw new Error(`superagent_create_pr: the version PR #${release.versionPrNumber} is not on ${branch}`)
    }
    return { number: existing.number ?? release.versionPrNumber, url: existing.url ?? null }
  }
  assertReleaseTaskActive(repo, run, 'superagent_create_pr')
  const titleCheck = validateConventionalCommit(title)
  if (!titleCheck.ok) {
    throw new Error(`superagent_create_pr: the PR title must follow Conventional Commits ("type(scope): summary", type one of ${CONVENTIONAL_TYPES.join(', ')}): ${titleCheck.error}`)
  }
  const result = await createPrWithIntent(scope, {
    ticket, run, binding, title, body, base: targetBase, forge,
    branch: branch as string,
    headSha: await headOf(scope, binding, run),
  })
  return { number: result.number, url: result.url }
}

/** Tool: push the Run branch through the plugin (intent recorded). */
export async function pushFromWorker(scope: RunnerScope, sessionId: string): Promise<PushOutcome> {
  const { repo } = scope
  const run = repo.runOf(runIdOfSession(scope, sessionId, 'superagent_push'))
  if (!run) throw new Error('superagent_push: run missing')
  const binding = repo.bindingOf(run.workspaceId)
  const branch = run.branch
  if (!binding || !branch) throw new Error('superagent_push: run has no branch')
  assertReleaseTaskActive(repo, run, 'superagent_push')
  const cwd = worktreePathFor(scope, run)
  const head = await proxiedRun(scope, binding)(['git', 'rev-parse', 'HEAD'], { cwd })
  const headSha = head.code === 0 ? head.stdout.trim() : undefined
  const callId = `push:${run.runId}:${shortHash(branch + (headSha ?? ''))}`
  const calls = ledgerOf(repo)
  const intent: CallIntent = {
    callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_push',
    argumentsDigest: shortHash(branch), expectedExternal: { branch, headSha },
    status: 'intent', createdAt: new Date().toISOString(),
  }
  await calls.put(callId, intent)
  const push = await proxiedRun(scope, binding)(['git', 'push', 'origin', branch], { cwd })
  if (push.code !== 0) {
    // The push may have reached the remote before the CLI reported a failure.
    const remote = await remoteHead(scope, binding, branch)
    if (headSha && remote === headSha) {
      await calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha, reconciled: true } })
      await recordReleasePush(scope, run, headSha)
      return { ok: true, branch, headSha }
    }
    const message = redact(push.stderr.trim()).slice(0, 300)
    await calls.put(callId, { ...intent, status: 'unknown', lastError: message })
    throw new Error(`superagent_push failed: ${message}`)
  }
  await calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha } })
  await recordReleasePush(scope, run, headSha)
  return { ok: true, branch, headSha }
}

/**
 * Tool: post one comment on the Run's PR/Issue through the plugin. The
 * CallIntent is recorded before the call so our own webhook echo is recognised
 * and never re-triggers a Run (design §6.2).
 */
export async function commentFromWorker(scope: RunnerScope, sessionId: string, body: unknown): Promise<CommentOutcome> {
  const { repo, forgeFor } = scope
  const run = repo.runOf(runIdOfSession(scope, sessionId, 'superagent_comment'))
  if (!run) throw new Error('superagent_comment: run missing')
  if (run.purpose === 'task') throw new Error('superagent_comment: a task Run has no Issue or PR of its own to comment on')
  const binding = repo.bindingOf(run.workspaceId)
  const ticket = repo.tickets.get(run.ticketId)
  if (!binding || !ticket) throw new Error('superagent_comment: binding or ticket missing')
  const text = String(body ?? '').trim()
  if (!text) throw new Error('superagent_comment: body is required')
  const target = ticket.number
  if (target === undefined) throw new Error('superagent_comment: ticket has no number')
  const callId = `comment:${run.runId}:${shortHash(text)}`
  const calls = ledgerOf(repo)
  const existing = calls.get(callId)
  if (existing?.status === 'confirmed' && existing.receipt?.commentId) {
    return { ok: true, commentId: existing.receipt.commentId, duplicate: true }
  }
  const intent: CallIntent = {
    callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_comment',
    argumentsDigest: shortHash(text), expectedExternal: { number: target, bodyDigest: shortHash(text) },
    status: 'intent', createdAt: new Date().toISOString(),
  }
  await calls.put(callId, intent)
  try {
    const forge = forgeFor(binding)
    const posted = await forge.comment(binding.project.repository, target, text, { objectType: ticket.objectType })
    await calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted.id, url: posted.url } })
    return { ok: true, commentId: posted.id ?? null, url: posted.url ?? null }
  } catch (error) {
    const message = redact(messageOf(error))
    await calls.put(callId, { ...intent, status: 'unknown', lastError: message })
    // A comment whose outcome is unknown cannot be echo-suppressed by id: a
    // human must check it instead of risking a duplicate or a loop.
    await markNeedsHuman(scope, binding, ticket, 'comment outcome is unknown; check the PR before continuing')
    return { ok: false, error: message }
  }
}
