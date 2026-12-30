// @ts-nocheck
// Platform-neutral IM contract. Only these stable fields cross into the core;
// platform details stay inside the adapter (design §2.2).
export const PLATFORMS = ['dingtalk', 'ilink', 'feishu', 'wecom']

/**
 * The target a message authorizes: a direct message authorizes its sender
 * (user), a group message authorizes the whole group.
 */
export function authorizationTarget(message) {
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
export function isAuthorizedByGrants(grants, message) {
  const target = authorizationTarget(message)
  if (!target.targetId) return false
  return (grants ?? []).some(g => g.type === target.type && g.targetId === target.targetId)
}
