import { createHash } from 'node:crypto'
import type { ChannelConfig } from '../shared.ts'
import type { TextMessage, Incoming, Interaction } from '../contracts/channel.ts'

function keyOf(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function afterBotMention(text: string, botName: string) {
  const prefix = '@' + botName
  if (botName && text.startsWith(prefix) && /\s/u.test(text.charAt(prefix.length)))
    return text.slice(prefix.length).trim()
}

export function authorize(
  config: ChannelConfig,
  msg: TextMessage | Interaction,
): Incoming | undefined {
  const { userId } = msg
  if (msg.botId !== config.botId || !config.allowedUsers.includes(userId)) return

  const event = 'kind' in msg
  let text = event ? '' : msg.text
  let groupId: string | undefined
  if (msg.chatType === 'group') {
    groupId = msg.groupId
    if (!groupId || !config.allowedGroups.includes(groupId) || (event && msg.kind === 'welcome'))
      return
    // Some callbacks already omit the addressed mention. Configuring a name
    // opts in to checking the literal prefix as well as the callback bot ID.
    if (!event && (config.botName || text.startsWith('@'))) {
      const body = afterBotMention(text, config.botName)
      if (!body) return
      text = body
    }
  }

  return {
    text,
    userId,
    groupId,
    messageId: event
      ? keyOf(config.botId, 'event', msg.messageId)
      : keyOf(config.botId, msg.messageId),
    conversation: keyOf(
      config.botId,
      config.workspaceId,
      config.agentPreset,
      msg.chatType,
      groupId,
      userId,
      [...config.allowedUsers].sort(),
      [...config.allowedGroups].sort(),
    ),
  }
}
