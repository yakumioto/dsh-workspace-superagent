// The IM commands the plugin answers itself, without involving the conversation Session:
// `/new` resets the conversation binding, `/release` drives the release task.
import { imConversationKey } from '../core/im-conversation.ts'
import { errorText } from '../core/session-host.ts'
import { redact } from '../util/redact.ts'
import type { ReleaseCommand } from '../core/im-conversation.ts'
import type { ReplyOutcome } from '../core/processed.ts'
import type { ReleaseManager } from '../release/manager.ts'
import type { ReleaseReply, ReleaseTaskSummary } from '../release/shared.ts'
import type { Binding, ImConversation, InboundMessage, ReleaseTask } from '../core/records.ts'
import type { AssemblyApi, InboundRecord } from '../core/assembly.ts'

/** The reset command's reply; the next message starts a fresh Session. */
export const IM_RESET_REPLY = '已开启新对话，下一条消息将在一个全新的会话中处理。'

/**
 * What one release command produced: the manager's own reply, or the status
 * read the `/release status` command answers with instead of an action.
 */
export type ReleaseCommandResult = ReleaseReply | { ok: true, task: ReleaseTaskSummary | null }

/**
 * The task facts a reply text quotes back: the manager's summary in every case,
 * and the whole stored record when the command reports one.
 */
type ReplyTask = Partial<ReleaseTaskSummary> & Partial<ReleaseTask>

/**
 * The reply one command writes back, narrowed to the two facts the command
 * reads: whether it was confirmed (`ok`) and, for a duplicate, whether the
 * message went out this time.
 */
export type DeliveryOutcome = Pick<ReplyOutcome, 'ok' | 'status' | 'error' | 'duplicate'>

/**
 * The storage this module reads and writes: the inbound message it answers and
 * the conversation binding `/new` drops.
 */
export interface ImCommandStore {
  inbound: {
    get(key: string): InboundMessage | undefined
    put(key: string, value: InboundMessage): Promise<void>
  }
  imConversations: {
    get(key: string): ImConversation | undefined
    delete(key: string): Promise<boolean>
  }
}

/** What the assembly root hands this module. */
export interface ImCommandsDeps {
  log: (message: string) => void
  releases: ReleaseManager
  repo: ImCommandStore
  api: Pick<AssemblyApi, 'sendReply' | 'failInbound' | 'scheduleReleaseTick'>
}

/** The IM command verbs the service exposes to inbound dispatch. */
export interface ImCommands {
  IM_RESET_REPLY: string
  resetImConversation(record: InboundRecord): Promise<null>
  releaseReplyText(action: ReleaseCommand, result: ReleaseCommandResult | null | undefined): string
  handleReleaseCommand(record: InboundRecord, binding: Binding, action: ReleaseCommand): Promise<null>
}

export function createImCommands({ log, releases, repo, api }: ImCommandsDeps): ImCommands {
  /** `/new`: drop the conversation binding and reply; the next message starts fresh. */
  async function resetImConversation(record: InboundRecord): Promise<null> {
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const dispatched: InboundMessage = { ...current, state: 'dispatched', attempts: (current.attempts ?? 0) + 1 }
    await repo.inbound.put(record.key, dispatched)
    try {
      const result: DeliveryOutcome = await api.sendReply(record.key, IM_RESET_REPLY)
      if (!result.ok || (result.duplicate && result.status !== 'sent')) {
        // Only a confirmed reply drops the old binding: a failed confirmation
        // is retried (sendReply is idempotent per inboundKey), not lost.
        await api.failInbound(dispatched, `reset reply failed: ${result.error ?? result.status ?? 'unknown error'}`)
        return null
      }
    } catch (error) {
      await api.failInbound(dispatched, `reset reply failed: ${errorText(error)}`)
      return null
    }
    const conversationKey = imConversationKey(record)
    if (repo.imConversations.get(conversationKey)) await repo.imConversations.delete(conversationKey)
    return null
  }

  /** The reply text for one release command outcome. */
  function releaseReplyText(action: ReleaseCommand, result: ReleaseCommandResult | null | undefined): string {
    if (action === 'status') {
      const task = result?.task
      if (!task) return '当前没有发布任务。'
      const lines = [`发布任务 ${task.taskId}：状态 ${task.state}，当前版本 ${task.currentVersion}，目标版本 ${task.targetVersion}（tag ${task.targetTag}）`]
      if (task.versionPrNumber !== undefined) lines.push(`版本 PR：#${task.versionPrNumber}`)
      if (task.error) lines.push(`失败原因：${task.error}`)
      return lines.join('\n')
    }
    if (!result?.ok) {
      if (result?.reason === 'in-progress') return `已有进行中的发布任务：目标 ${result.task?.targetTag}（状态 ${result.task?.state}）。同一项目同时只允许一个发布任务。`
      if (result?.reason === 'disabled') return '该工作区已关闭发布功能（release: false）。'
      if (result?.reason === 'no-changes') return `最新 tag ${result.currentTag ?? '（无）'} 之后没有新提交，没有可发布的变更。`
      if (result?.reason === 'no-bump') return `最新 tag ${result.currentTag ?? '（无）'} 之后没有 feat/fix/breaking 提交，无需提升版本。`
      if (result?.reason === 'tag-taken') return `目标 tag ${result.targetTag} 已被占用，无法发布。`
      if (result?.reason === 'too-late') return `发布任务 ${result.task?.taskId} 已创建 tag，不能取消。`
      if (result?.reason === 'tag-unverified') return `发布任务 ${result.task?.taskId} 的 tag 创建结果未知且无法读取远端，暂不能取消：${result.task?.error ?? '稍后重试'}`
      if (result?.reason === 'tag-conflict') return `发布任务 ${result.task?.taskId} 的目标 tag 已指向其他提交，任务已暂停为冲突，不能取消。`
      if (result?.reason === 'not-paused') return `发布任务 ${result.task?.taskId} 当前状态为 ${result.task?.state}，无需重试。`
      if (result?.reason === 'not-found') return '没有找到对应的发布任务。'
      if (result?.reason === 'not-open') return `发布任务 ${result.task?.taskId} 已结束（${result.task?.state}）。`
      if (result?.error) return `发布操作失败：${result.error}`
      return '发布操作未完成。'
    }
    // The status branch above answers with the summary alone; every other
    // outcome is the manager's own reply, which may carry the whole record.
    const reply = result as ReleaseReply
    const task: ReplyTask = reply.task ?? reply.record ?? {}
    if (action === 'confirm') return `已确认发布 ${task.targetTag}（从 ${task.currentVersion} 计算为 ${task.targetVersion}），正在准备版本 PR（分支 ${task.versionPrBranch}）。人工合并版本 PR 且校验通过后由插件打 tag 并创建 Release。`
    if (action === 'cancel') return `已取消发布任务 ${task.taskId}。`
    if (action === 'retry') return task.state === 'paused'
      ? `已重试发布任务 ${task.taskId}，但仍暂停：${task.error ?? '等待再次校验'}。`
      : `已重试发布任务 ${task.taskId}，当前状态 ${task.state}。`
    return '发布操作已完成。'
  }

  /**
   * Handle `/release` in an IM conversation: confirm a release (compute and
   * freeze the target version and start the version PR Worker Run), or read,
   * cancel or retry the project's release task. Handled by the plugin itself
   * and answered directly; the conversation Session is not involved.
   */
  async function handleReleaseCommand(record: InboundRecord, binding: Binding, action: ReleaseCommand): Promise<null> {
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const dispatched: InboundMessage = { ...current, state: 'dispatched', attempts: (current.attempts ?? 0) + 1 }
    await repo.inbound.put(record.key, dispatched)
    let result: ReleaseCommandResult
    try {
      if (action === 'confirm') result = await releases.request(binding)
      else if (action === 'status') result = { ok: true, task: releases.status(binding) }
      else if (action === 'cancel') result = await releases.cancel(binding)
      else result = await releases.retry(binding)
      if (result?.ok && action !== 'status') api.scheduleReleaseTick()
    } catch (error) {
      log(`release command ${action} failed: ${redact(errorText(error))}`)
      result = { ok: false, error: redact(errorText(error)) }
    }
    try {
      const reply: DeliveryOutcome = await api.sendReply(record.key, releaseReplyText(action, result))
      if (!reply.ok || (reply.duplicate && reply.status !== 'sent')) {
        await api.failInbound(dispatched, `release reply failed: ${reply.error ?? reply.status ?? 'unknown error'}`)
        return null
      }
    } catch (error) {
      await api.failInbound(dispatched, `release reply failed: ${errorText(error)}`)
      return null
    }
    return null
  }

  return { IM_RESET_REPLY, handleReleaseCommand, releaseReplyText, resetImConversation }
}
