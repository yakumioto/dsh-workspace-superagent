// IM conversation identity and title rules. One Workspace x Bot x
// Conversation owns one long-lived Session (see ADR 0023); the same key
// serializes its messages and names its durable binding.
import { formatSessionTitle } from './session-host.ts'

/** The release command an IM message may carry. */
export type ReleaseCommand = 'confirm' | 'status' | 'cancel' | 'retry'

/**
 * The fields an IM conversation key is derived from: the identity of an
 * inbound message. `conversationType` is optional and defaults to `dm`.
 */
export interface ImConversationIdentity {
  workspaceId: string
  platform: string
  botId: string
  conversationType?: 'dm' | 'group' | undefined
  conversationId: string
}

/** The exact message that starts a fresh conversation. */
export function isImReset(text: unknown): boolean {
  return String(text ?? '').trim().toLowerCase() === '/new'
}

/**
 * The release command in an IM conversation: `/release` (confirm a version
 * bump), `/release status`, `/release cancel`, `/release retry`. Returns null
 * when the message is not a release command. The command is handled by the
 * plugin itself, not by the conversation Session.
 */
export function parseReleaseCommand(text: unknown): ReleaseCommand | null {
  const raw = String(text ?? '').trim()
  if (!/^\/release$/i.test(raw) && !/^\/release\s+/i.test(raw)) return null
  const rest = raw.replace(/^\/release\s*/i, '').trim().toLowerCase()
  if (rest === '' || rest === 'confirm') return 'confirm'
  if (rest === 'status') return 'status'
  if (rest === 'cancel') return 'cancel'
  if (rest === 'retry') return 'retry'
  return null
}

/**
 * Whether an IM message is a command the plugin itself handles and answers
 * directly (`/new` or `/release`), never a message for the conversation
 * Session. Such a message gets no "received" receipt.
 */
export function isImCommand(text: unknown): boolean {
  return isImReset(text) || parseReleaseCommand(text) !== null
}

/** One conversation's durable identity: workspace, platform, bot, type and id. */
export function imConversationKey(record: ImConversationIdentity): string {
  return [
    record.workspaceId, record.platform, record.botId,
    record.conversationType ?? 'dm', record.conversationId,
  ].join('|')
}

// Messages that carry no topic of their own. Their turn inherits the
// conversation's current title; anything else becomes the new topic.
const CONTINUATION_WORDS = new Set([
  '继续', '继续吧', '请继续', '接着来', '接着', '好的', '好', '好吧', '好滴', '好呀', '好啊',
  '嗯', '嗯嗯', '行', '行吧', '可以', '没问题', '就这样', '就这样做', '就这样吧',
  '按这个来', '按这个做', '就按这个来', '开始吧', '执行吧', '动手吧', '收到', '明白', '知道了',
  '谢谢', '多谢', '感谢', '辛苦了', '是的', '对', '对的', '没错', '然后呢',
  'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'go on', 'go ahead', 'proceed',
  'thanks', 'thank you', 'thx', 'sounds good', 'lgtm', 'done',
])

/** Whether a message only acknowledges or continues without naming a topic. */
export function isContinuationMessage(text: unknown): boolean {
  const segments = String(text ?? '').toLowerCase()
    .split(/[\s，。！？、,.!?;；:：~～…]+/u)
    .filter(Boolean)
  return segments.length > 0 && segments.every(part => CONTINUATION_WORDS.has(part))
}

/**
 * The title of an IM conversation Session: `问答 · <latest topic>`. A message
 * without a topic of its own keeps the previous title; there is no short id and
 * no project name.
 */
export function imSessionTitle(text: unknown, previousTitle: string | null = null): string | null {
  if (previousTitle && isContinuationMessage(text)) return previousTitle
  const summary = String(text ?? '').trim()
  if (!summary) return previousTitle ?? null
  return formatSessionTitle({ type: '问答', summary })
}
