import {
  WSClient,
  WSAuthFailureError,
  type TemplateCard,
  type WsFrame,
} from '@wecom/aibot-node-sdk'
import type { ActionCard, Interaction, Receiver, Reply } from '../contracts/channel.ts'
import { parseInteraction, parseMessage } from './inbound.ts'
import { streamReply } from './reply.ts'
import type { ConnectionState } from '../status.ts'

function buttons(card: ActionCard): TemplateCard {
  const hint = '失效后请发送「菜单」获取新卡。'
  return {
    card_type: 'button_interaction',
    task_id: card.id,
    source: { desc: '5 分钟内仅可操作一次' },
    main_title: { title: card.title, desc: card.description },
    sub_title_text: card.detail ? card.detail + '\n' + hint : hint,
    button_list: card.buttons.map(({ text, key }) => ({
      text,
      key,
      style: key === 'stop' ? 2 : 1,
    })),
  }
}

function notice(event: Extract<Interaction, { kind: 'click' }>, text: string): TemplateCard {
  const hint =
    event.key === 'result' ? '…\n发送「查看结果」查看全文。' : '…\n发送「菜单」查看详情。'
  const chars = Array.from(text)
  return {
    card_type: 'text_notice',
    task_id: event.cardId,
    // WeCom rejects text notices without a card action (42045). Never link to a private session.
    card_action: { type: 1, url: 'https://github.com/xing-labs/dsh-wecom-channel#readme' },
    main_title: {
      title:
        event.key === 'help'
          ? '常用指令'
          : event.key === 'status'
            ? '查询时的任务状态'
            : '操作结果',
    },
    sub_title_text: chars.length > 112 ? chars.slice(0, 112 - hint.length).join('') + hint : text,
  }
}

export function connect(
  client: WSClient,
  router: Receiver,
  status: (state: ConnectionState) => void,
  warn: (message: string) => void,
) {
  let connection = new AbortController()
  let online = false
  let conflict = false
  client.on('authenticated', () => {
    if (conflict) return
    if (connection.signal.aborted) connection = new AbortController()
    online = true
    status('online')
  })
  client.on('event.disconnected_event', () => {
    conflict = true
    online = false
    connection.abort()
    status('conflict')
    warn('另一实例已连接当前机器人，已停止抢占。')
  })
  client.on('disconnected', () => {
    online = false
    connection.abort()
    if (!conflict) status('offline')
  })
  client.on('reconnecting', () => {
    if (!conflict) status('reconnecting')
  })
  client.on('error', error => {
    if (!conflict) status('error')
    warn(error instanceof WSAuthFailureError ? '机器人认证失败，请检查凭据。' : '机器人连接异常。')
  })
  function receive(frame: WsFrame) {
    const request = frame.headers?.req_id
    if (!online || !request) return
    const { signal } = connection
    const receivedAt = Date.now()
    const message = parseMessage(frame.body)
    if (!message) return
    const original = { headers: { req_id: request } }
    const reply = streamReply(
      async (id, content, finish, card) => {
        if (!online || signal.aborted) return
        // A combined reply can be acknowledged while only its text is displayed.
        // Both replies stay bound to the incoming request, including during a long task.
        if (card) await client.replyTemplateCard(original, buttons(card))
        else await client.replyStream(original, id, content, finish)
      },
      source => {
        if (source === 'command') warn('业务命令回复未送达，请在业务系统中核实执行结果。')
        else if ('unsupported' in message) warn('消息类型提示未送达。')
        else warn('回复未送达，用户可通过 /result 查询。')
      },
      receivedAt,
    )
    void router.receive(message, reply, receivedAt).catch(() => warn('消息处理失败。'))
  }
  for (const type of ['text', 'image', 'mixed', 'voice', 'file', 'video'] as const) {
    client.on(`message.${type}`, frame => {
      if (frame.body?.msgtype === type) receive(frame)
    })
  }
  function interact(frame: WsFrame, kind: Interaction['kind']) {
    const request = frame.headers?.req_id
    if (!online || !request || !router.interact) return
    const { signal } = connection
    const receivedAt = Date.now()
    const event = parseInteraction(frame.body)
    if (!event || event.kind !== kind) return
    const original = { headers: { req_id: request } }
    let answered = false
    const respond: Reply['finish'] = async (text, card) => {
      if (answered || signal.aborted || Date.now() >= receivedAt + 5000) return
      answered = true
      try {
        if (event.kind === 'welcome')
          await client.replyWelcome(
            original,
            card
              ? { msgtype: 'template_card', template_card: buttons(card) }
              : { msgtype: 'text', text: { content: text } },
          )
        else await client.updateTemplateCard(original, notice(event, text), [event.userId])
      } catch {
        warn('交互回复未确认，用户可发送「菜单」查看当前状态。')
      }
    }
    void router.interact(event, respond, receivedAt, signal).catch(() => warn('交互事件处理失败。'))
  }
  if (router.interact) {
    client.on('event.enter_chat', frame => interact(frame, 'welcome'))
    client.on('event.template_card_event', frame => interact(frame, 'click'))
  }
  status('connecting')
  client.connect()
  return () => {
    online = false
    connection.abort()
    client.disconnect()
    client.removeAllListeners()
    status('disabled')
  }
}

export function createClient(botId: string, secret: string) {
  // The SDK's diagnostic output can contain raw frames.
  const silent = () => {}
  return new WSClient({
    botId,
    secret,
    maxReconnectAttempts: -1,
    logger: { debug: silent, info: silent, warn: silent, error: silent },
  })
}
