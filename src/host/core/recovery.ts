// Startup recovery and Run side effects: interrupted Runs, Runs a shutdown stopped, the
// intent-ledger reconciliation and the outbox retry.
import { prSourceKindForRun } from './provenance.ts'
import { redact } from '../util/redact.ts'
import { errorText, hostService } from './session-host.ts'
import type { PrSummary } from '../forge/index.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { AssemblyApi } from './assembly.ts'
import type { EndedRun, RunEndOutcome } from './epic-service.ts'
import type { AdapterLookup } from './bindings.ts'
import type { ImReplyTarget } from '../im/types.ts'
import type { AgentRegistryPort, HostContext } from './ports.ts'
import type { Binding, BotBinding, CallIntent, InboundMessage, LedgerCall, OutboxItem, Run, Ticket } from './records.ts'
import type { RouterResult, Router } from './router.ts'
import type { SessionHost } from './session-host.ts'
import type { SessionRegistry } from './session-registry.ts'
import type { ServiceFlags } from './service-state.ts'

/**
 * CallIntent tools that post a comment; an unconfirmed intent must never be
 * retried blindly (it could duplicate the comment).
 */
const COMMENT_TOOLS = new Set<string>(['superagent_comment', 'superagent_review_comment', 'superagent_triage_comment'])

/** What the assembly root hands this module. */
export interface RecoveryDeps {
  adapters: AdapterLookup
  ctx: HostContext
  epicOrchestrator: RecoveryEpic
  forgeFor: RecoveryForgeResolver
  host: SessionHost
  log: (message: string) => void
  repo: RecoveryStore
  router: Pick<Router, 'finishRun' | 'requeueTicket'>
  runner: RecoveryRunner
  sessions: SessionRegistry
  worktrees: RecoveryWorktrees
  flags: Pick<ServiceFlags, 'stopping'>
  api: Pick<AssemblyApi, 'markInboundReplied' | 'recoverOrphanedInbound' | 'waitForHumanOnUnknownIntent'>
}

/**
 * The CallIntent ledger as this module reads it back: `receipt` and
 * `expectedExternal` named (`LedgerCall`) while a write keeps the stored
 * `CallIntent`, the same view `router.ts`, `processed.ts` and
 * `runner/scope.ts` declare for the same reason.
 */
export interface RecoveryStore {
  calls: {
    get(callId: string): LedgerCall | undefined
    entries(): Iterable<[string, LedgerCall]>
    put(callId: string, value: CallIntent): Promise<void>
  }
  inbound: {
    get(key: string): InboundMessage | undefined
  }
  outbox: {
    put(key: string, value: OutboxItem): Promise<void>
  }
  releaseTasks: {
    get(key: string): { taskId: string, state: string, resumeState?: string } | undefined
    put(key: string, value: unknown): Promise<void>
  }
  runs: {
    get(key: string): Run | undefined
    put(key: string, value: Run): Promise<void>
  }
  tickets: {
    get(key: string): Ticket | undefined
    put(key: string, value: Ticket): Promise<void>
  }
  allBindings(): Binding[]
  activeRuns(workspaceId: string): Run[]
  ticketsOfWorkspace(workspaceId: string): Ticket[]
  runsOfTicket(ticketId: string): Run[]
  pendingOutbox(): OutboxItem[]
  allCalls(): CallIntent[]
  botOf(botId: string): BotBinding | undefined
}

/** The recovery and Run-side-effect verbs the service exposes to the assembly root. */
export interface Recovery {
  retryOutbox(): Promise<void>
  recoverInterrupted(): Promise<void>
  resumeInterruptedByShutdown(): Promise<void>
  reconcileRunSideEffects(binding: Binding, run: Run): Promise<string>
  scheduleReclaim(): void
}

/**
 * The Epic verbs this module calls on a finished Run: the fold that has to see
 * an interruption here instead of believing a Run that no longer exists is
 * still the Epic's active turn.
 */
export interface RecoveryEpic {
  onRunEnd(run: EndedRun | null | undefined, outcome?: RunEndOutcome): Promise<void>
}

/**
 * The forge read this module makes: the PRs on one branch, listed without a
 * report of which checkout they belong to. `branch` admits no value because a
 * creation intent may record none and the Run's own branch is what is looked
 * up then, exactly as the platform call has always been made.
 */
export interface RecoveryForge {
  findPrForBranch(repository: string, branch: string | undefined): Promise<PrSummary[]>
}

/** Resolve the platform seam for one workspace's binding. */
export type RecoveryForgeResolver = (binding: Binding) => RecoveryForge

/** The one Runner verb the reconciliation reads: a branch's remote head, or null. */
export interface RecoveryRunner {
  remoteHead(binding: Binding, branch: string): Promise<string | null>
}

/** The one worktree verb this module calls (see `reclaimWorkspace`). */
export interface RecoveryWorktrees {
  reclaimWorkspace(binding: Binding): Promise<unknown>
}

/**
 * One outbox `payload`, which both writers of an IM receipt name the same way:
 * the inbound key the receipt answers and the text it sends.
 */
interface OutboxPayload {
  inboundKey: string
  text: string
}

/** A branch PR the reconciliation accepts: the identity the guard proved present. */
type FoundPr = PrSummary & { number: PlatformNumber }

/** The host's live Session registry, as the "another process still holds it" check reads it. */
interface LiveSessionService {
  get?(sessionId: string): unknown
}

export function createRecovery({
  adapters, ctx, epicOrchestrator, forgeFor, host, log, repo, router, runner, sessions, worktrees, flags, api,
}: RecoveryDeps): Recovery {
  async function retryOutbox(): Promise<void> {
    for (const item of repo.pendingOutbox()) {
      // Stopping abandons the remaining receipts instead of writing them after
      // the domain closes; they stay pending for the next process.
      if (flags.stopping) return
      if (item.kind !== 'im-reply' && item.kind !== 'im-ack') continue
      const { inboundKey, text } = (item.payload ?? {}) as OutboxPayload
      const record = repo.inbound.get(inboundKey)
      if (!record) continue
      // A failed receipt for a message already answered, superseded or dead is
      // stale: never let it arrive after the real reply.
      if (item.kind === 'im-ack' && (record.state === 'done' || record.state === 'interrupted' || record.state === 'dead' || record.state === 'unauthorized')) {
        await repo.outbox.put(item.outboxId, { ...item, status: 'dead', lastError: `stale ack: message is ${record.state}` })
        continue
      }
      const bot = repo.botOf(record.botId)
      const adapter = bot ? adapters.get(bot.platform) : undefined
      if (!bot || !adapter) continue
      try {
        await adapter.send(bot, record.replyTarget as ImReplyTarget | undefined, text)
        await repo.outbox.put(item.outboxId, { ...item, status: 'sent', attempts: (item.attempts ?? 0) + 1 })
        if (item.kind === 'im-reply') await api.markInboundReplied(inboundKey, record)
      } catch (error) {
        const attempts = (item.attempts ?? 0) + 1
        await repo.outbox.put(item.outboxId, {
          ...item, attempts, status: attempts >= 5 ? 'dead' : 'pending',
          lastError: redact(errorText(error)),
        })
      }
    }
  }

  /**
   * Startup recovery (requirement §7.2, AT-13):
   *   1. A Run left `running` by a previous process is interrupted — never
   *      assumed complete or restarted blindly. Its remote side effects are
   *      reconciled first: a PR-creation intent without a receipt is checked
   *      against the platform; a confirmed PR is linked, an unconfirmed one
   *      stays `unknown` and the ticket waits for a human.
   *   2. A `queued` Run never started a Worker and stays queued for the pump.
   *   3. Inbound IM messages orphaned by the previous process are returned to
   *      pending (or marked dead after their retry limit); pending messages
   *      are then redelivered into their conversation's Session.
   */
  async function recoverInterrupted(): Promise<void> {
    for (const binding of repo.allBindings()) {
      for (const run of repo.activeRuns(binding.workspaceId)) {
        const live = hostService<AgentRegistryPort>(ctx, 'agents')?.get?.(run.sessionId)
        if (live && hostService<LiveSessionService>(ctx, 'sessions')?.get?.(run.sessionId)) {
          // Another host process still holds this Session: do not start a
          // second writer while it may still be writing.
          log(`run ${run.runId}: Session ${run.sessionId} is still live; leaving it running`)
          continue
        }
        let sideEffects = 'none confirmed'
        try {
          sideEffects = await reconcileRunSideEffects(binding, run)
        } catch (error) {
          log(`run ${run.runId}: side-effect reconciliation failed: ${redact(errorText(error))}`)
        }
        const reason = run.interruptedBy === 'shutdown'
          ? `plugin stopped while the run was active (planned reload); side effects: ${sideEffects}`
          : `host restarted while the run was active; verify remote side effects before retrying (${sideEffects})`
        const ended: Run = { ...run, status: 'interrupted', endedAt: new Date().toISOString(), error: reason }
        await repo.runs.put(run.runId, ended)
        await router.finishRun(run.runId, ended)
        // An Epic or a sub Issue is driven by the stored record, so the record
        // has to see the interruption here as well: otherwise the Epic would
        // keep a Run that no longer exists as its active turn.
        try { await epicOrchestrator.onRunEnd(ended, ended) } catch (error) {
          log(`epic run end failed: ${redact(errorText(error))}`)
        }
        log(`run ${run.runId}: marked interrupted after restart (${sideEffects})`)
      }
    }
    // Unconfirmed external intents block their PR ticket's write-side runs.
    // A creation intent that can no longer be confirmed waits for a human.
    for (const call of [...repo.calls.entries()].map(([, c]) => c)) {
      if (call.toolName === 'superagent_create_pr' && call.status === 'intent') {
        const unknown: CallIntent = { ...call, status: 'unknown', lastError: 'host restarted before the receipt was recorded' }
        await repo.calls.put(call.callId, unknown)
        await api.waitForHumanOnUnknownIntent(call, 'PR creation could not be confirmed after restart')
        log(`call ${call.callId}: creation intent left unconfirmed after restart`)
      } else if ((call.toolName === 'superagent_comment' || call.toolName === 'superagent_review_comment'
        || call.toolName === 'superagent_triage_comment') && call.status === 'intent') {
        await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the comment receipt was recorded' })
        await api.waitForHumanOnUnknownIntent(call, 'comment could not be confirmed after restart')
      }
    }
    await api.recoverOrphanedInbound()
  }

  /**
   * A planned plugin stop (a configuration save reloads the plugin) is not a
   * crash: a Run it interrupted is resumed once the next start has verified
   * that the Run left no unconfirmed external action. An unresolved
   * CallIntent of the interrupted Run keeps the ticket in needs_human for a
   * human; earlier Runs' outcomes were already handed to the operator.
   */
  async function resumeInterruptedByShutdown(): Promise<void> {
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      for (const ticket of repo.ticketsOfWorkspace(binding.workspaceId)) {
        if (ticket.state !== 'needs_human') continue
        const runs = repo.runsOfTicket(ticket.ticketId)
        const latest = runs.reduce<Run | null>((newest, run) => {
          const at = String(run.endedAt ?? run.startedAt ?? '')
          const newestAt = newest ? String(newest.endedAt ?? newest.startedAt ?? '') : ''
          return !newest || at >= newestAt ? run : newest
        }, null)
        if (!latest || latest.status !== 'interrupted' || latest.interruptedBy !== 'shutdown') continue
        // Only the interrupted Run's own actions matter: an older unknown
        // outcome was already handed to the operator before this Run started.
        const unresolved = repo.allCalls()
          .some(c => c.runId === latest.runId && (c.status === 'intent' || c.status === 'unknown'))
        if (unresolved) continue
        const result: RouterResult = await router.requeueTicket(ticket.ticketId)
        if (result.admit) log(`resumed ${ticket.ticketId} after a planned plugin stop as ${result.runId}`)
      }
    }
  }

  async function reconcileRunSideEffects(binding: Binding, run: Run): Promise<string> {
    const calls = [...repo.calls.entries()].map(([, c]) => c).filter(c => c.runId === run.runId)
    const notes: string[] = []
    for (const call of calls) {
      if (call.toolName === 'superagent_create_pr' && call.status !== 'confirmed' && call.status !== 'failed') {
        const branch = call.expectedExternal?.branch ?? run.branch
        const expected = call.expectedExternal ?? {}
        const found: PrSummary[] = await forgeFor(binding).findPrForBranch(binding.project.repository, branch).catch(() => [])
        // A PR is claimed only when its branch, base, head commit and
        // repository match the recorded creation intent; a same-named branch PR
        // (or a branch-only match) is never accepted as this Run's creation.
        const pr = (found ?? []).find((item: PrSummary | undefined): item is FoundPr => item?.number !== undefined
          && (item.headRefName === undefined || item.headRefName === branch)
          && (expected.base === undefined || item.baseRefName === undefined || item.baseRefName === expected.base)
          && (!expected.headSha || !item.headRefOid || item.headRefOid === expected.headSha)
          && (expected.repository === undefined || item.repository === undefined || item.repository === expected.repository)
          && (run.purpose !== 'release' ? true
            : Boolean(expected.repository && expected.headSha && expected.base && item.headRefOid === expected.headSha)))
        if (pr) {
          await repo.calls.put(call.callId, { ...call, status: 'confirmed', receipt: { prNumber: pr.number, url: pr.url, headSha: pr.headRefOid, repository: binding.project.repository, branch, base: expected.base } })
          const ticket = repo.tickets.get(run.ticketId)
          const prKey = [binding.workspaceId, binding.project.repository, 'pr', String(pr.number)].join('|')
          if (!repo.tickets.get(prKey)) {
            await repo.tickets.put(prKey, {
              ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: pr.number,
              repository: binding.project.repository, state: 'tracking', title: '',
              labels: [], externalState: 'open',
              source: { kind: prSourceKindForRun(run), runId: run.runId, actor: ticket?.source?.actor },
              links: ticket ? [{ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId }] : [],
              branch, worktreeId: run.worktreeId,
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            })
          }
          notes.push(`PR #${pr.number} confirmed`)
        } else {
          await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted; no matching PR found on the platform' })
          notes.push('PR creation unconfirmed')
          if (run.purpose === 'release' && run.releaseTaskId) {
            const task = repo.releaseTasks.get(run.releaseTaskId)
            if (task && (found?.length > 0) && found.some(item => String(item.state ?? '').toLowerCase() === 'open')) {
              // An open PR on the branch cannot be claimed by branch name:
              // pause for a human check, never tag by branch. A historical
              // merged PR is not claimed either but does not block a fresh
              // attempt (the release manager starts a new Worker Run).
              await repo.releaseTasks.put(task.taskId, {
                ...task, state: 'paused', resumeState: task.state === 'preparing' ? 'preparing' : task.state,
                error: redact(`version PR(s) ${found.filter(item => String(item.state ?? '').toLowerCase() !== 'merged').map(item => `#${item.number}`).join(', ')} on ${branch} could not be proven to belong to this release task after restart`),
                updatedAt: new Date().toISOString(),
              })
            }
          }
        }
      }
      if (call.toolName === 'superagent_push' && call.status !== 'confirmed') {
        const branch = call.expectedExternal?.branch ?? run.branch
        const expected = call.expectedExternal?.headSha
        const remote = branch ? await runner.remoteHead(binding, branch).catch(() => null) : null
        if (remote && expected && remote === expected) {
          await repo.calls.put(call.callId, { ...call, status: 'confirmed', receipt: { branch, headSha: remote } })
          notes.push(`push ${branch} confirmed`)
        } else if (remote && !expected) {
          notes.push(`push ${branch} remote head ${remote}`)
        } else {
          await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the push receipt was recorded' })
          notes.push('push unconfirmed')
        }
      }
      if (COMMENT_TOOLS.has(call.toolName) && call.status !== 'confirmed') {
        // A comment cannot be looked up reliably by content; keep it unknown
        // and let a human check rather than posting twice.
        await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the comment receipt was recorded' })
        notes.push('comment unconfirmed')
      }
    }
    return notes.length ? notes.join('; ') : 'no external action pending'
  }

  // A Session that held a worktree may be disposed after the worktree was
  // marked `unknown` (for example after its Run ended). Re-evaluate then
  // instead of waiting for the next Run end or event (issue #51).
  function scheduleReclaim(): void {
    if (flags.stopping) return
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false || binding.policy?.reclaimWorktrees === false) continue
      void worktrees.reclaimWorkspace(binding).catch((error: unknown) => log(`reclaim failed: ${redact(errorText(error))}`))
    }
  }

  return { reconcileRunSideEffects, recoverInterrupted, resumeInterruptedByShutdown, retryOutbox, scheduleReclaim }
}
