// Platform-neutral IM contract. Only these stable fields cross into the core;
// platform details stay inside the adapter (design §2.2).
import type { BotBinding, Grant } from '../core/records.ts'

/** Every messaging platform name this plugin's vocabulary reserves. */
export const PLATFORMS = ['dingtalk', 'ilink', 'feishu', 'wecom'] as const

/** One platform name: exactly the members of `PLATFORMS`. */
export type Platform = (typeof PLATFORMS)[number]

/** Whether a value names a platform, so an opaque string narrows to `Platform`. */
export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && PLATFORMS.some(platform => platform === value)
}

/** How a conversation with the bot is shaped on the platform. */
export type ImConversationType = 'dm' | 'group'

/** The conversation a message arrived in; `id` and `title` are the platform's own. */
export interface ImConversationRef {
  id?: string
  title?: string
  type?: ImConversationType
}

/** Who wrote a message, in the platform's identifiers. */
export interface ImSender {
  platformUserId?: string
  displayName?: string
}

/**
 * The DingTalk reply target: the message's `sessionWebhook` (usable until
 * `expiresAt`) plus the coordinates the active-send API falls back to.
 */
export interface DingtalkReplyTarget {
  kind: 'dingtalk'
  url?: string
  expiresAt: number
  conversationId?: string
  conversationType?: ImConversationType
  senderId?: string
  robotCode?: string
}

/** The WeChat iLink reply target: the user to answer and the conversation's `context_token`. */
export interface IlinkReplyTarget {
  kind: 'ilink'
  userId: string
  contextToken?: string
}

/**
 * The target a reply is sent to, opaque to the core: it is stored as JSON on
 * the inbound record (`InboundMessage.replyTarget`) and only the platform's own
 * adapter reads it back.
 */
export type ImReplyTarget = DingtalkReplyTarget | IlinkReplyTarget

/** One inbound message, normalized away from its platform. */
export interface ImMessage {
  /** The platform's own message id, which is also the adapter's dedupe key. */
  key: string
  platform: Platform
  conversation: ImConversationRef
  sender: ImSender
  text: string
  replyTarget: ImReplyTarget
  receivedAt: string
}

/** A normalized message as an adapter delivers it: the bot that received it is known. */
export interface ImInboundMessage extends ImMessage {
  botId: string
}

/** What a message authorizes: its sender (user) or its whole conversation (group). */
export interface AuthorizationTarget {
  type: 'user' | 'group'
  targetId: string
  label: string
}

/**
 * The target a message authorizes: a direct message authorizes its sender
 * (user), a group message authorizes the whole group.
 */
export function authorizationTarget(message: ImMessage): AuthorizationTarget {
  if (message.conversation?.type === 'group') {
    return {
      type: 'group',
      targetId: message.conversation.id ?? '',
      label: message.conversation.title ?? '',
    }
  }
  return {
    type: 'user',
    targetId: message.sender?.platformUserId ?? '',
    label: message.sender?.displayName ?? '',
  }
}

/** Whether a workspace's grant list authorizes this message. */
export function isAuthorizedByGrants(grants: readonly Grant[] | undefined, message: ImMessage): boolean {
  const target = authorizationTarget(message)
  if (!target.targetId) return false
  return (grants ?? []).some(g => g.type === target.type && g.targetId === target.targetId)
}

/**
 * The bot credentials an adapter's `loadCredentials` resolves: the platform
 * login the host reads out of the bot's configuration.
 */
export interface ImCredentials {
  clientId?: string
  clientSecret?: string
}

/** One bot's connection state, as its adapter reports it. */
export type ImBotStatus = 'starting' | 'running' | 'failed' | 'stopped'

/** What one send confirms: the platform's message id when it reports one, and how it went out. */
export interface ImSendResult {
  messageId?: string
  via: 'sessionWebhook' | 'api'
}

/** What an adapter hands a normalized message to; it never awaits the result. */
export type ImInboundHandler = (message: ImInboundMessage) => Promise<unknown> | undefined

/** One platform's adapter, as the core drives it. */
export interface ImAdapter {
  platform: Platform
  start(bot: BotBinding, onInbound: ImInboundHandler): Promise<void>
  stop(botId: string): Promise<void>
  send(bot: BotBinding, target: ImReplyTarget | undefined, text: string): Promise<ImSendResult>
  status(botId: string): ImBotStatus
}
