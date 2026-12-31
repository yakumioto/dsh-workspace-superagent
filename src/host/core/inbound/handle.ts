// Accepting one IM message: authorization, the durable inbound record, the immediate receipt
// and the terminal states a failed or superseded message ends in.
import { authPromptText } from '../../im/auth.ts'
import { authorizationTarget, isAuthorizedByGrants } from '../../im/types.ts'
import { shortHash } from '../../util/ids.ts'
import { redact } from '../../util/redact.ts'
import { MAX_INBOUND_ATTEMPTS } from './session.ts'
import type { ImInboundMessage } from '../../im/types.ts'
import type { InboundMessage, OutboxItem } from '../records.ts'
import type { ReplyOutcome } from '../processed.ts'
import type { InboundStore } from '../ports.ts'
import type { AssemblyApi } from '../assembly.ts'
import type { AdapterLookup } from './session.ts'

/** The immediate receipt sent on receiving an authorized IM message (issue #191). */
export const IM_RECEIVED_ACK = '已收到，正在交由会话中处理。'

/** What the assembly root hands this module. */
export interface InboundHandleDeps {
  adapters: AdapterLookup
  log: (message: string) => void
  repo: InboundStore
  api: Pick<AssemblyApi,
    'acknowledgedEligible' | 'dispatchInbound' | 'failInbound' | 'issueAuthCode'
    | 'markInboundDead' | 'markInboundInterrupted' | 'markInboundReplied'>
}

/** The reply verbs one inbound module exposes (see `assembly.ts`). */
export interface InboundHandle {
  ackInbound(record: InboundMessage): Promise<void>
  failInbound(record: InboundMessage, reason: string): Promise<void>
  handleInbound(message: ImInboundMessage): Promise<void>
  markInboundDead(record: InboundMessage, reason: string): Promise<void>
  markInboundInterrupted(key: string, reason: string): Promise<void>
  markInboundReplied(inboundKey: string, record: InboundMessage): Promise<void>
  sendReply(inboundKey: string, text: string, options?: { scope?: string }): Promise<ReplyOutcome>
}

export function createInboundHandle({ adapters, log, repo, api }: InboundHandleDeps) {
  async function handleInbound(message) {
    const bot = repo.botOf(message.botId)
    if (!bot || !bot.enabled) { log(`inbound: unknown or disabled bot ${message.botId}`); return }
    const key = `${message.platform}|${message.botId}|${message.key}`
    const prior = repo.inbound.get(key)
    if (prior && prior.state !== 'pending') return
    if (prior) return await api.dispatchInbound(prior)
    const target = authorizationTarget(message)
    const authorized = target.targetId !== '' && isAuthorizedByGrants(repo.grantsOfWorkspace(bot.workspaceId), message)
    const record = {
      key, platform: message.platform, botId: message.botId, workspaceId: bot.workspaceId,
      conversationId: message.conversation.id,
      conversationType: message.conversation.type,
      senderId: message.sender.platformUserId,
      ...(message.sender.displayName ? { senderDisplayName: message.sender.displayName } : {}),
      text: message.text, replyTarget: message.replyTarget,
      receivedAt: message.receivedAt, state: authorized ? 'pending' : 'unauthorized',
    }
    await repo.inbound.put(key, record)
    if (!authorized) {
      if (target.targetId === '') {
        log(`inbound rejected: message from bot ${message.botId} has no authorizable target`)
        return
      }
      log(`inbound unauthorized: ${target.type} ${target.targetId} has no grant for workspace ${bot.workspaceId}`)
      const code = await api.issueAuthCode(bot.workspaceId, { ...target, platform: message.platform })
      await sendReply(key, authPromptText(code.code))
      return
    }
    const binding = repo.bindingOf(bot.workspaceId)
    if (!binding) return
    // A plugin-internal message (a task result) and a command the plugin
    // handles itself (/new, /release) are answered directly; only an ordinary
    // authorized message gets the immediate receipt before dispatch.
    if (api.acknowledgedEligible(record)) {
      await ackInbound(record)
    }
    await api.dispatchInbound(record, { fresh: true })
  }

  /**
   * Tell the user their message was received while the conversation Session is
   * resumed and its turn runs. Keyed by inbound message in the outbox so a
   * retry, replay or restart never sends a second receipt; it never marks the
   * inbound message done (the Session's superagent_reply does that).
   */
  async function ackInbound(record) {
    const outboxId = `ack:${record.key}`
    const existing = repo.outbox.get(outboxId)
    if (existing && (existing.status === 'sent' || existing.status === 'dead')) return
    if (!existing) {
      await repo.outbox.put(outboxId, {
        outboxId, kind: 'im-ack', idempotencyKey: outboxId,
        payload: { inboundKey: record.key, text: IM_RECEIVED_ACK }, status: 'pending', attempts: 0, createdAt: new Date().toISOString(),
      })
    }
    const bot = repo.botOf(record.botId)
    const adapter = adapters.get(bot?.platform)
    if (!bot || !adapter) return
    const item = repo.outbox.get(outboxId)
    try {
      await adapter.send(bot, record.replyTarget, IM_RECEIVED_ACK)
      await repo.outbox.put(outboxId, { ...item, status: 'sent', attempts: (item.attempts ?? 0) + 1 })
    } catch (error) {
      await repo.outbox.put(outboxId, {
        ...item, status: 'pending', attempts: (item.attempts ?? 0) + 1,
        lastError: redact(String(error?.message ?? error)),
      })
    }
  }

  async function markInboundDead(record, reason) {
    const current = repo.inbound.get(record.key) ?? record
    if (current.state === 'done' || current.state === 'unauthorized' || current.state === 'dead' || current.state === 'interrupted') return
    await repo.inbound.put(record.key, { ...current, state: 'dead', lastError: redact(reason) })
    log(`inbound ${record.key} marked dead: ${redact(reason)}`)
  }

  /** A newer message of the conversation superseded this one: never retried. */
  async function markInboundInterrupted(key, reason) {
    const current = repo.inbound.get(key)
    if (!current || (current.state !== 'dispatched' && current.state !== 'pending')) return
    await repo.inbound.put(key, { ...current, state: 'interrupted', lastError: redact(reason) })
    log(`inbound ${key} interrupted: ${redact(reason)}`)
  }

  /** A failed or timed-out turn is retried a bounded number of times. */
  async function failInbound(record, reason) {
    const current = repo.inbound.get(record.key) ?? record
    if (current.state !== 'dispatched' && current.state !== 'pending') return
    const attempts = current.attempts ?? 0
    if (attempts >= MAX_INBOUND_ATTEMPTS) return await markInboundDead(current, reason)
    await repo.inbound.put(record.key, { ...current, state: 'pending', lastError: redact(reason) })
    log(`inbound ${record.key} failed (attempt ${attempts}/${MAX_INBOUND_ATTEMPTS}): ${redact(reason)}`)
  }

  async function sendReply(inboundKey, text, options = {}) {
    const record = repo.inbound.get(inboundKey)
    if (!record) throw new Error('superagent_reply: unknown replyTargetRef')
    const bot = repo.botOf(record.botId)
    const adapter = adapters.get(bot?.platform)
    if (!bot || !adapter) throw new Error('superagent_reply: bot adapter unavailable')
    // `options.scope` names the round a system message belongs to (a processed
    // notice): the same text in a later round is a different outbox entry.
    const scope = options?.scope ? `${options.scope}|` : ''
    const outboxId = `reply:${shortHash(inboundKey + '|' + scope + text)}`
    const existing = repo.outbox.get(outboxId)
    if (existing) {
      if (existing.status === 'sent') await markInboundReplied(inboundKey, record)
      return { ok: true, duplicate: true, status: existing.status }
    }
    await repo.outbox.put(outboxId, {
      outboxId, kind: 'im-reply', idempotencyKey: outboxId,
      payload: { inboundKey, text: text.slice(0, 4000) }, status: 'pending', attempts: 0, createdAt: new Date().toISOString(),
    })
    try {
      const sent = await adapter.send(bot, record.replyTarget, text.slice(0, 4000))
      await repo.outbox.put(outboxId, { ...repo.outbox.get(outboxId), status: 'sent', attempts: 1 })
      await markInboundReplied(inboundKey, record)
      return { ok: true, messageId: sent?.messageId ?? null }
    } catch (error) {
      const item = repo.outbox.get(outboxId)
      await repo.outbox.put(outboxId, { ...item, status: 'pending', attempts: (item.attempts ?? 0) + 1, lastError: redact(String(error?.message ?? error)) })
      return { ok: false, error: redact(String(error?.message ?? error)) }
    }
  }

  /**
   * A successfully sent reply marks its inbound message `done`, except a
   * message already superseded by a newer message: `interrupted` is terminal
   * and its late reply (for example an Issue-processed notice) does not make
   * it a successful answer.
   */
  async function markInboundReplied(inboundKey, record) {
    const latest = repo.inbound.get(inboundKey) ?? record
    if (latest.state === 'interrupted') return
    await repo.inbound.put(inboundKey, { ...latest, state: 'done' })
  }

  return { IM_RECEIVED_ACK, ackInbound, failInbound, handleInbound, markInboundDead, markInboundInterrupted, markInboundReplied, sendReply }
}
