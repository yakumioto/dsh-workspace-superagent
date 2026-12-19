// Platform-neutral IM contract. Only these stable fields cross into the core;
// platform details stay inside the adapter (design §2.2).
export const PLATFORMS = ['dingtalk', 'feishu', 'wecom']

export function isAllowedSender(bot, message) {
  const allowed = bot.allowedUsers ?? []
  if (allowed.length === 0) return false
  if (!allowed.includes(message.sender.platformUserId)) return false
  if (message.conversation.type === 'group') {
    const groups = bot.allowedGroups
    if (Array.isArray(groups) && groups.length > 0 && !groups.includes(message.conversation.id)) return false
  }
  return true
}
