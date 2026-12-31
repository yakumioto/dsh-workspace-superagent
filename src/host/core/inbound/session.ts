// Answering one inbound message in its conversation's long-lived Session, and replaying (or
// recovering) the messages a restart left pending.
import { imConversationKey, imSessionTitle, isImReset, parseReleaseCommand } from '../im-conversation.ts'
import {
  SESSION_SOURCE_KIND, errorText, idleHostAgent, sessionInUse, sessionIsArchived, sessionIsLive,
} from '../session-host.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from '../session-lifecycle.ts'
import { buildImPrompt } from '../worker-prompt.ts'
import { newId } from '../../util/ids.ts'
import { redact } from '../../util/redact.ts'
import { workspaceDirectory } from '../../util/workspace-path.ts'
import { SUPERSEDED_REASON } from './queue.ts'
import type { ImMessage as PromptImMessage, PromptBaseContext } from '../worker-prompt.ts'
import type { InboundMessage, Binding, ImConversation } from '../records.ts'
import type { ConversationQueue, ServiceFlags } from '../service-state.ts'
import type { HostContext } from '../ports.ts'
import type { RuntimeConfig } from '../runtime-config.ts'
import type { SessionHost } from '../session-host.ts'
import type { SessionRegistry } from '../session-registry.ts'
import type { SessionLifecycle, SessionOutcome, StartSessionOptions } from '../session-lifecycle.ts'
import type { BaseSnapshotResult, WorktreeBinding } from '../worktrees.ts'
import type { WorkspaceRegistry } from '../../util/workspace-path.ts'
import type { AssemblyApi, InboundSessionStart } from '../assembly.ts'

/**
 * How many times one inbound message may be dispatched before it is marked
 * dead instead of retried.
 */
export const MAX_INBOUND_ATTEMPTS = 3

/** The one launcher verb this module calls (see `runner/types.ts`). */
export interface InboundLauncher {
  start(options: StartSessionOptions): SessionLifecycle
}

/** What the assembly root hands this module. */
export interface InboundSessionDeps {
  ctx: HostContext
  /**
   * The Session host. This module never calls it: the launcher owns the host's
   * handle, and every verb a start needs is the launcher's. It stays in the
   * bag so the module is handed the same collaborators as its siblings.
   */
  host: SessionHost
  launcher: InboundLauncher
  log: (message: string) => void
  repo: InboundSessionStore
  runtime: Pick<RuntimeConfig, 'prompts'>
  sessions: SessionRegistry
  worktrees: InboundWorktrees
  flags: ServiceFlags
  api: Pick<AssemblyApi,
    'ackInbound' | 'acknowledgedEligible' | 'dispatchInbound' | 'failInbound' | 'handleReleaseCommand'
    | 'markInboundDead' | 'markInboundInterrupted' | 'resetImConversation' | 'scheduleReclaim'>
}

/**
 * The `workspaceRegistry` service as this module reads it: the narrowed
 * registry's own `list`/`environments` (`util/workspace-path.ts`) plus the
 * per-Workspace record lookup it answers here.
 */
export interface InboundWorkspaceRegistry extends WorkspaceRegistry {
  get?(workspaceId: string): InboundWorkspaceRecord | undefined
}

/** One registered Workspace record, in whichever shape the host exposes it. */
export interface InboundWorkspaceRecord {
  id?: unknown
  path?: unknown
  title?: unknown
  defaultEnvironmentId?: unknown
}

/**
 * The storage this module reads and writes: the inbound records it answers,
 * the per-conversation Session binding, and the listings the replay and the
 * startup recovery scan.
 */
export interface InboundSessionStore {
  inbound: {
    get(key: string): InboundMessage | undefined
    put(key: string, value: InboundMessage): Promise<void>
  }
  imConversations: {
    get(key: string): ImConversation | undefined
    put(key: string, value: ImConversation): Promise<void>
  }
  pendingInbound(): InboundMessage[]
  allInbound(): InboundMessage[]
}

/**
 * The worktree manager as this module reads it: the base snapshot an IM
 * Session reads code from, and its release. A `WorktreeManager` over stored
 * bindings satisfies it.
 */
export interface InboundWorktrees {
  ensureBaseSnapshot(
    binding: WorktreeBinding,
    options?: { throttleMs?: number, holder?: string | null },
  ): Promise<BaseSnapshotResult>
  releaseSnapshot(workspaceId: string, holder: string | null | undefined): void
}

/** The Session verbs this module exposes to the queue and to startup. */
export interface InboundSession {
  readonly MAX_INBOUND_ATTEMPTS: number
  bindImConversation(record: InboundMessage, sessionId: string, title?: string | null): Promise<void>
  recoverOrphanedInbound(): Promise<void>
  replayPendingInbound(): Promise<void>
  startInboundSession(
    record: InboundMessage,
    binding: Binding,
    active?: ConversationQueue['active'],
  ): Promise<InboundSessionStart | null>
}

/**
 * What one IM prompt is handed as its base facts: the snapshot the Session
 * reads code from, or the failure that stopped one being taken, either way
 * with the workspace checkout the Session runs in.
 */
type InboundPromptBase =
  | (BaseSnapshotResult & { workspacePath: string })
  | { ok: false, baseBranch: string, error: string, workspacePath: string }

export function createInboundSession({
  ctx, host, launcher, log, repo, runtime, sessions, worktrees, flags, api,
}: InboundSessionDeps): InboundSession {
  /** Persist which Session currently represents one IM conversation. */
  async function bindImConversation(
    record: InboundMessage, sessionId: string, title?: string | null,
  ): Promise<void> {
    const conversationKey = imConversationKey(record)
    const existing = repo.imConversations.get(conversationKey)
    if (existing && existing.sessionId === sessionId && existing.title === title) return
    const now = new Date().toISOString()
    await repo.imConversations.put(conversationKey, {
      conversationKey,
      sessionId,
      ...(title ? { title } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
  }

  /**
   * Answer one inbound message in its conversation's long-lived Session
   * through the shared launcher: resume the bound Session (creating one on the
   * first message or when it is gone/archived/unusable), deliver only this
   * message, then dispose the Agent after the turn. Returns `{ finished }`, a
   * promise that settles when the turn ends and the Session is disposed.
   */
  async function startInboundSession(
    record: InboundMessage,
    binding: Binding,
    active: ConversationQueue['active'] = null,
  ): Promise<InboundSessionStart | null> {
    if (flags.stopping) return null
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const attempts = (current.attempts ?? 0) + 1
    if (attempts > MAX_INBOUND_ATTEMPTS) {
      await api.markInboundDead(current, current.lastError ?? 'inbound retry limit reached')
      return null
    }
    if (isImReset(current.text)) return await api.resetImConversation(current)
    const releaseAction = parseReleaseCommand(current.text)
    if (releaseAction !== null) return await api.handleReleaseCommand(current, binding, releaseAction)
    const conversationKey = imConversationKey(record)
    const bound = repo.imConversations.get(conversationKey)
    const archived = bound ? sessionIsArchived(ctx, bound.sessionId) : false
    // A Session still live in the host may be either busy (a running Agent or
    // one owned by another process) or merely kept idle by the GUI. An idle
    // host Agent accepts the next message; a busy one is never replaced, and
    // its message stays pending without spending an attempt.
    const adoptedAgent = bound && !archived ? idleHostAgent(ctx, sessions, bound.sessionId) : undefined
    if (bound && !archived && sessionInUse(ctx, sessions, bound.sessionId)) {
      log(`inbound ${record.key}: conversation session ${bound.sessionId} is still in use`)
      return null
    }
    if (active?.superseded) return null
    const dispatched: InboundMessage = { ...current, state: 'dispatched', attempts }
    await repo.inbound.put(record.key, dispatched)
    if (active?.superseded) {
      // A newer message arrived while this one was being marked dispatched:
      // keep it interrupted instead of starting a turn nobody waits for.
      await api.markInboundInterrupted(record.key, SUPERSEDED_REASON)
      return null
    }
    let sessionId = bound && !archived ? bound.sessionId : null
    let resuming = Boolean(sessionId)
    if (archived) log(`inbound ${record.key}: conversation session ${bound?.sessionId} is archived; starting a new one`)
    // `HostContext.get` answers `unknown`; the registry is read through the
    // same narrow shape the Session modules narrow their host services to.
    const workspaceRegistry = ctx.get?.('workspaceRegistry') as InboundWorkspaceRegistry | undefined
    const workspacePath = workspaceDirectory(workspaceRegistry, workspaceRegistry?.get?.(binding.workspaceId)) ?? binding.workspacePath
    const holder = record.key
    let prompt: string
    try {
      // A plugin-internal task result reads no code: it needs no base snapshot.
      let base: InboundPromptBase | null = null
      if (!record.synthetic) {
        try {
          base = { ...(await worktrees.ensureBaseSnapshot(binding, { holder })), workspacePath }
        } catch (error) {
          const message = redact(errorText(error))
          log(`inbound ${record.key}: base sync failed: ${message}`)
          base = { ok: false, baseBranch: binding.policy.baseBranch, error: message, workspacePath }
        }
      }
      const imMessage: PromptImMessage = {
        platform: record.platform,
        conversation: { id: record.conversationId, type: record.conversationType ?? 'dm' },
        sender: { platformUserId: record.senderId, displayName: record.senderDisplayName },
        text: record.text, ref: record.key,
      }
      // The prompt's base block reads only the facts above; a base snapshot's
      // own nullable commit/path are not part of that view (`worker-prompt.ts`).
      prompt = buildImPrompt(imMessage, runtime.prompts(), {
        base: base as PromptBaseContext | null,
      })
    } catch (error) {
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      await api.failInbound(dispatched, `deliver failed: ${errorText(error)}`)
      return null
    }
    const previousTitle = bound?.title ?? null
    // A plugin-internal task result keeps the conversation's topic title.
    const title = record.synthetic ? (previousTitle ?? '问答') : (imSessionTitle(record.text, previousTitle) ?? previousTitle ?? '问答')
    if (active?.superseded) {
      // A newer message arrived while this one was being prepared: do not
      // start its turn; the newest message runs next.
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      return null
    }
    const launch = (id: string, resume: boolean): SessionLifecycle => launcher.start({
      sessionId: id,
      resume,
      adoptedAgent: id === adoptedAgent?.id ? adoptedAgent : undefined,
      binding,
      inboundKey: record.key,
      workspacePath,
      preset: binding.policy.agentPreset,
      model: binding.policy.model,
      title,
      ...(resuming ? { previousTitle } : {}),
      prompt,
      source: { kind: SESSION_SOURCE_KIND, fields: { inboundKey: record.key } },
      timeoutMs: binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
      abortIf: () => flags.stopping,
      onEvent: (event) => { if (event?.type === 'turn/end' && active) active.turnEnded = true },
      afterTurn: async ({ turnEnd, timedOut }) => {
        try {
          // On host shutdown the message stays dispatched; the next start's
          // orphan recovery returns it to pending (issue #71).
          if (flags.stopping) return
          const latest = repo.inbound.get(record.key) ?? dispatched
          if (latest.state === 'done' || latest.state === 'interrupted') return
          const kind = turnEnd?.data?.reason?.kind
          if (timedOut) await api.failInbound(latest, 'turn timed out')
          else if (kind === 'error' || kind === 'blocked' || kind === 'aborted') await api.failInbound(latest, `turn ended (${kind})`)
          else if (kind === 'disposed') await api.failInbound(latest, 'session disposed before a reply')
          else await api.markInboundDead(latest, 'turn ended without superagent_reply')
        } catch (error) {
          log(`inbound ${record.key}: settle failed: ${redact(errorText(error))}`)
        }
      },
    })
    if (!sessionId) sessionId = newId('session')
    let lifecycle = launch(sessionId, resuming)
    let started = await lifecycle.ready
    if (!started.ok && resuming && started.phase === 'create' && !flags.stopping
      && !sessionIsLive(ctx, sessions, sessionId)) {
      // The bound Session cannot be resumed (deleted or unreadable): start a
      // fresh one and rebind. A live Session is never replaced.
      log(`inbound ${record.key}: cannot resume conversation session ${sessionId}, starting a fresh one: ${started.error}`)
      sessionId = newId('session')
      resuming = false
      lifecycle = launch(sessionId, false)
      started = await lifecycle.ready
    }
    if (!started.ok) {
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      if (started.aborted) return null
      if (started.phase === 'busy') {
        // The host Agent began its own turn meanwhile: leave the message
        // pending for the retry tick without spending an attempt — unless a
        // newer message superseded it while it was being started.
        const latest = repo.inbound.get(record.key) ?? current
        if (latest.state !== 'interrupted') await repo.inbound.put(record.key, { ...latest, state: 'pending' })
        return null
      }
      const label = started.phase === 'create' ? 'session create' : started.phase
      await api.failInbound(dispatched, `${label} failed: ${started.error}`)
      return null
    }
    // Record the title actually applied: a human rename leaves the binding's
    // previous title intact so the next turn does not mistake it for the plugin's.
    await bindImConversation(record, sessionId, started.titleApplied ? title : previousTitle)
    if (active) active.agent = sessions.get(sessionId)?.agent ?? null
    // A newer message that arrived while this Session was still being resumed
    // cancels the turn just delivered instead of letting it run.
    if (active?.superseded) active.interrupt()
    const finished: Promise<void> = lifecycle.done.then(async (outcome: SessionOutcome) => {
      // The Session is disposed: release its hold on the base snapshot and
      // re-evaluate so the snapshot is reclaimed (if clean and unread by any
      // other IM Session) without waiting for the periodic sweep.
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      api.scheduleReclaim()
      if (outcome.ok || outcome.aborted) return
      await api.failInbound(repo.inbound.get(record.key) ?? dispatched, `${outcome.phase} failed: ${outcome.error}`)
    })
    return { finished }
  }

  /** Re-deliver pending inbound messages (new arrival, retry timer or restart). */
  async function replayPendingInbound(): Promise<void> {
    for (const record of repo.pendingInbound()) {
      // Stopping abandons the replay: these messages are still pending in the
      // store, so the next process delivers them instead of this one writing
      // a receipt against a domain that is already closing.
      if (flags.stopping) return
      // A message that crashed between storing and acknowledging, or one left
      // pending by an earlier process, still gets its receipt once (the
      // outbox key makes it idempotent for a message already acknowledged).
      if (api.acknowledgedEligible(record)) await api.ackInbound(record)
      await api.dispatchInbound(record)
    }
  }

  /**
   * Startup recovery: a message left dispatched by a previous process has no
   * live temporary Session, so return it to pending for a bounded retry or
   * mark it dead when its attempts are spent.
   */
  async function recoverOrphanedInbound(): Promise<void> {
    const activeKeys = new Set(sessions.values()
      .filter(entry => entry.inboundKey)
      .map(entry => entry.inboundKey))
    for (const record of repo.allInbound()) {
      if (record.state !== 'dispatched' || activeKeys.has(record.key)) continue
      const attempts = record.attempts ?? 0
      if (attempts >= MAX_INBOUND_ATTEMPTS) {
        await repo.inbound.put(record.key, { ...record, state: 'dead', lastError: 'host restarted before a reply; retry limit reached' })
        log(`inbound ${record.key}: orphaned dispatched message marked dead`)
      } else {
        await repo.inbound.put(record.key, { ...record, state: 'pending' })
        log(`inbound ${record.key}: orphaned dispatched message restored to pending`)
      }
    }
  }

  return { MAX_INBOUND_ATTEMPTS, bindImConversation, recoverOrphanedInbound, replayPendingInbound, startInboundSession }
}
