// The per-conversation inbound queue: one turn at a time per conversation, a fresh message
// supersedes the turn in flight (issue #142), and the active turn it interrupts.
import { CANCEL_CAUSE } from '../cancel-cause.ts'
import { imConversationKey, isImCommand } from '../im-conversation.ts'
import { errorText } from '../session-host.ts'
import { redact } from '../../util/redact.ts'
import type { AssemblyApi } from '../assembly.ts'
import type { Binding, InboundMessage } from '../records.ts'
import type { ActiveInboundTurn, ConversationQueue, ServiceFlags, ServiceState } from '../service-state.ts'

/**
 * Why a message is marked `interrupted`: a newer message of the same
 * conversation superseded it, so it is never retried.
 */
export const SUPERSEDED_REASON = 'superseded by a newer message'

/** What the assembly root hands this module. */
export interface InboundQueueDeps {
  log: (message: string) => void
  repo: InboundQueueStore
  state: Pick<ServiceState, 'conversationQueues'>
  flags: ServiceFlags
  api: Pick<AssemblyApi,
    'failInbound' | 'markInboundInterrupted' | 'runInBackground' | 'startInboundSession' | 'wakeIfIdle'>
}

/**
 * The storage this module reads: the binding of the workspace a message came
 * from, which is what its dispatch starts the Session from.
 */
export interface InboundQueueStore {
  bindingOf(workspaceId: string): Binding | undefined
}

/** The queue verbs the assembly root exposes to the inbound modules. */
export interface InboundQueue {
  /** The reason a superseded message is recorded with. */
  readonly SUPERSEDED_REASON: string
  acknowledgedEligible(record: InboundMessage): boolean
  createActive(recordKey: string): ActiveInboundTurn
  dispatchInbound(record: InboundMessage, options?: { fresh?: boolean }): Promise<void>
  dispatchQueued(record: InboundMessage, key: string): Promise<void>
  drainConversation(key: string): void
  interruptActive(queue: ConversationQueue | null | undefined): Promise<void>
}

export function createInboundQueue({ log, repo, state, flags, api }: InboundQueueDeps): InboundQueue {
  /** Ordinary authorized messages get a receipt; synthetic messages and plugin commands do not. */
  function acknowledgedEligible(record: InboundMessage): boolean {
    return !record.synthetic && !isImCommand(record.text)
  }

  function drainConversation(key: string): void {
    const queue = state.conversationQueues.get(key)
    if (!queue) return
    if (flags.stopping) { state.conversationQueues.delete(key); return }
    const next = queue.pending.shift()
    if (!next) { queue.busy = false; state.conversationQueues.delete(key); return }
    // The dispatch runs outside any awaited chain: its failure is logged here
    // so it can never reach the host's process-level rejection handler.
    api.runInBackground('inbound dispatch', async () => await dispatchQueued(next, key))
  }

  async function dispatchQueued(record: InboundMessage, key: string): Promise<void> {
    let finished: Promise<void> | null = null
    const active = createActive(record.key)
    const queue = state.conversationQueues.get(key)
    if (queue) queue.active = active
    try {
      const binding = repo.bindingOf(record.workspaceId)
      if (binding) finished = (await api.startInboundSession(record, binding, active))?.finished ?? null
    } catch (error) {
      log(`inbound dispatch failed: ${redact(errorText(error))}`)
      await api.failInbound(record, errorText(error))
    }
    if (finished) {
      void finished.catch(error => log(`inbound session turn failed: ${redact(errorText(error))}`))
        .finally(() => {
          const current = state.conversationQueues.get(key)
          if (current && current.active === active) current.active = null
          drainConversation(key)
          api.wakeIfIdle()
        })
        // The bookkeeping above runs store through the queue: a failure there
        // must be logged, never left as an unhandled rejection.
        .catch(error => log(`inbound queue drain failed: ${redact(errorText(error))}`))
    } else {
      if (queue && queue.active === active) queue.active = null
      drainConversation(key)
      api.wakeIfIdle()
    }
  }

  /**
   * Cancel the turn currently running for a conversation, because a newer
   * message arrived. The superseded message is marked `interrupted` (never
   * retried); the caller queues the new message to run as soon as the host
   * ends the cancelled turn and the old Agent is disposed.
   */
  async function interruptActive(queue: ConversationQueue | null | undefined): Promise<void> {
    const active = queue?.active
    if (!active || active.turnEnded) return
    active.interrupt()
    if (active.recordKey) await api.markInboundInterrupted(active.recordKey, SUPERSEDED_REASON)
  }

  /**
   * The message currently dispatched or answered in one conversation. A newer
   * message supersedes it: `interrupt()` flags the supersession and, once its
   * Agent is known and its turn has not ended, cancels that turn with a legal
   * DSH `user` cause exactly once.
   */
  function createActive(recordKey: string): ActiveInboundTurn {
    return {
      recordKey, agent: null, turnEnded: false, superseded: false, cancelSent: false,
      interrupt() {
        this.superseded = true
        if (this.agent && !this.cancelSent && !this.turnEnded) {
          this.cancelSent = true
          try { this.agent.cancel?.(CANCEL_CAUSE.interrupt()) } catch {}
        }
      },
    }
  }

  /**
   * Accept one inbound message. A fresh message arriving while the
   * conversation is already answering cancels that turn and goes to the head
   * of the queue, so it runs next in the same Session; a re-delivery (retry
   * tick or replay) of an older message never interrupts a turn and waits its
   * turn behind the others.
   */
  async function dispatchInbound(record: InboundMessage, { fresh = false }: { fresh?: boolean } = {}): Promise<void> {
    if (flags.stopping) return
    const key = imConversationKey(record)
    let queue = state.conversationQueues.get(key)
    if (!queue) { queue = { busy: false, pending: [], active: null }; state.conversationQueues.set(key, queue) }
    if (queue.busy) {
      // A re-delivery of the message already waiting or answering is not a new
      // arrival.
      if (queue.pending.some(item => item.key === record.key)) return
      if (queue.active?.recordKey === record.key) return
      if (fresh) {
        // The newest message runs next; older pending messages keep their
        // place behind it and are still answered, never silently dropped.
        queue.pending.unshift(record)
        await interruptActive(queue)
      } else {
        queue.pending.push(record)
      }
      return
    }
    queue.busy = true
    await dispatchQueued(record, key)
  }

  return { SUPERSEDED_REASON, acknowledgedEligible, createActive, dispatchInbound, dispatchQueued, drainConversation, interruptActive }
}
