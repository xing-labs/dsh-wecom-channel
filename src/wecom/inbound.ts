import { z as schema } from 'zod'
import type { Interaction, Message } from '../contracts/channel.ts'

const id = schema.string().trim().min(1)
const envelope = schema.object({
  msgid: id,
  aibotid: id,
  chattype: schema.enum(['group', 'single']),
  chatid: schema.string().trim().optional(),
  from: schema.object({ userid: id }),
})
const media = schema.object({ url: schema.string().trim().min(1) })
const content = schema.object({ content: schema.string() })
const mixedItem = schema.discriminatedUnion('msgtype', [
  schema.object({ msgtype: schema.literal('text'), text: content }),
  schema.object({ msgtype: schema.literal('image'), image: media }),
])
const inbound = schema.discriminatedUnion('msgtype', [
  envelope.extend({
    msgtype: schema.literal('text'),
    text: schema.object({ content: schema.string().trim().min(1) }),
  }),
  envelope.extend({ msgtype: schema.literal('image'), image: media }),
  envelope.extend({ msgtype: schema.literal('voice'), voice: content }),
  envelope.extend({ msgtype: schema.literal('file'), file: media }),
  envelope.extend({ msgtype: schema.literal('video'), video: media }),
  envelope.extend({
    msgtype: schema.literal('mixed'),
    mixed: schema.object({ msg_item: schema.array(mixedItem).min(1) }),
  }),
])

export function parseMessage(body: unknown): Message | undefined {
  const message = inbound.safeParse(body).data
  if (!message || (message.chattype === 'group' && !message.chatid)) return
  const identity = {
    botId: message.aibotid,
    messageId: message.msgid,
    chatType: message.chattype,
    groupId: message.chattype === 'group' ? message.chatid : undefined,
    userId: message.from.userid,
  }
  if (message.msgtype === 'text') return { ...identity, text: message.text.content }
  // Only a leading text block can address the bot. Ignore transcripts and media URLs.
  const first =
    message.msgtype === 'mixed' && identity.groupId ? message.mixed.msg_item[0] : undefined
  const leadingText = first?.msgtype === 'text' ? first.text.content.trimStart() : ''
  return { ...identity, unsupported: true, leadingText }
}

const button = schema.object({ task_id: id, event_key: id })
const callback = envelope.extend({
  msgtype: schema.literal('event'),
  chattype: envelope.shape.chattype.optional(),
  event: schema.object({
    eventtype: schema.enum(['enter_chat', 'template_card_event']),
    task_id: id.optional(),
    event_key: id.optional(),
    template_card_event: button.optional(),
  }),
})

export function parseInteraction(body: unknown): Interaction | undefined {
  const message = callback.safeParse(body).data
  if (!message) return
  const { event, chatid } = message
  const chattype = message.chattype ?? (chatid ? 'group' : 'single')
  if (chattype === 'group' ? !chatid : chatid) return
  const identity = {
    botId: message.aibotid,
    userId: message.from.userid,
    messageId: message.msgid,
    chatType: chattype,
    groupId: chatid || undefined,
  } as const
  if (event.eventtype === 'enter_chat')
    return chattype === 'group' ? undefined : { ...identity, kind: 'welcome' }
  // The SDK models flat keys. WeCom also delivers a nested template_card_event.
  const nested = event.template_card_event
  if (nested && (event.task_id || event.event_key)) return
  const { task_id, event_key } = nested ?? event
  if (task_id && event_key) return { ...identity, kind: 'click', cardId: task_id, key: event_key }
}
