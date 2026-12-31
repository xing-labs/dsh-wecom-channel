import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import {
  DefaultLogger,
  EventType,
  MessageHandler,
  MessageType,
  WsCmd,
  type BaseMessage,
  type TextMessage as WecomText,
} from '@wecom/aibot-node-sdk'
import { assert, expect, test, vi } from 'vitest'
import { authorize } from '../src/channel/authorization.ts'
import type { CommandEvent, CommandHandler } from '../src/index.ts'
import { createCommandRegistry } from '../src/channel/commands.ts'
import { ConversationQueue, limits } from '../src/channel/queue.ts'
import { RequestContext, workWindowMs } from '../src/contracts/request.ts'
import type { ActionCard, Reply, Message, TaskHandler } from '../src/contracts/channel.ts'
import { connect, createClient } from '../src/wecom/connection.ts'
import { streamReply } from '../src/wecom/reply.ts'
import { Router } from '../src/channel/router.ts'
import { openStorage } from '../src/storage/domain.ts'
import { ReceiptStore, type ReceiptRow } from '../src/storage/receipts.ts'
import type { ConnectionState } from '../src/status.ts'
import { parseInteraction, parseMessage } from '../src/wecom/inbound.ts'
import { config, memoryDomain, memoryTable } from './fixtures.ts'

function storage() {
  return new ReceiptStore(memoryTable<ReceiptRow>())
}

async function unexpectedTask(): Promise<never> {
  throw new Error('Unexpected model call')
}

function frame(id: string, content: string, userid = 'a'): WecomText {
  return {
    aibotid: 'bot',
    msgid: id,
    chattype: 'group',
    chatid: 'team',
    msgtype: MessageType.Text,
    from: { userid },
    text: { content },
  }
}

function message(id: string, content: string, userid = 'a') {
  const msg = parseMessage(frame(id, content, userid))
  assert.isDefined(msg)
  return msg
}

function accepted(body: Message, options = config) {
  const input = authorize(options, body)
  assert.isDefined(input)
  return input
}

test('群聊同时验证机器人、成员、群与触发前缀，私聊和不同成员互相隔离', () => {
  const group = message('1', '@助手 问题')
  const direct = parseMessage({ ...frame('1', '问题'), chattype: 'single', chatid: '' })
  assert.isDefined(direct)
  expect(direct.groupId).toBeUndefined()
  expect(parseMessage({ ...frame('1', '问题'), chattype: 'single' })).toEqual(direct)
  for (const chatid of [undefined, '  '])
    expect(parseMessage({ ...frame('1', '问题'), chatid })).toBeUndefined()
  expect(parseMessage({ ...frame('1', '问题'), msgtype: 'file' })).toBeUndefined()
  for (const rejected of [
    { ...group, botId: 'other' },
    { ...group, groupId: 'private' },
    { ...group, groupId: undefined },
    message('1', '@助手 问题', 'c'),
    message('1', '@助手甲 问题'),
    message('1', '普通消息'),
    { ...direct, userId: 'c' },
  ])
    expect(authorize(config, rejected)).toBeUndefined()
  const a = accepted(group)
  expect(a.text).toBe('问题')
  expect(a.conversation).toBe(accepted(message('2', '@助手 追问')).conversation)
  expect(a.conversation).not.toBe(accepted(message('2', '@助手 追问', 'b')).conversation)
  expect(a.conversation).not.toBe(accepted(direct).conversation)
  expect(a.conversation).not.toBe(accepted(group, { ...config, workspaceId: 'other' }).conversation)
  const unnamed = { ...config, botName: '' }
  expect(accepted(message('2', '已去掉前缀'), unnamed).text).toBe('已去掉前缀')
  expect(authorize(unnamed, message('2', '@Override'))).toBeUndefined()
  const groupImage = parseMessage({
    ...frame('3', '@助手 问题'),
    msgtype: 'image',
    image: { url: 'https://example.invalid/media' },
  })
  assert.isDefined(groupImage)
  expect(authorize(config, groupImage)).toBeUndefined()
  expect(authorize(unnamed, groupImage)).toBeDefined()
  expect(authorize(unnamed, { ...groupImage, groupId: 'other' })).toBeUndefined()
})

test('非文本消息只向获准的原请求提示一次，图文和语音中的文字不触发命令或任务', async () => {
  const client = createClient('bot', 'test-only')
  vi.spyOn(client, 'connect').mockReturnValue(client)
  vi.spyOn(client, 'disconnect').mockImplementation(() => {})
  const reply = vi.spyOn(client, 'replyStream').mockImplementation(async frame => frame)
  const commands = createCommandRegistry()
  const handler = vi.fn<CommandHandler>()
  commands.register('/日报', handler)
  const tasks = { run: vi.fn<TaskHandler['run']>(), control: vi.fn<TaskHandler['control']>() }
  const table = memoryTable<ReceiptRow>()
  const router = new Router(
    config,
    new ReceiptStore(table),
    tasks,
    commands,
    new AbortController().signal,
  )
  const warn = vi.fn<(message: string) => void>()
  const close = connect(client, router, () => {}, warn)
  const sdk = new MessageHandler(new DefaultLogger())
  const send = (req_id: string, body: BaseMessage) =>
    sdk.handleFrame({ cmd: WsCmd.CALLBACK, headers: { req_id }, body }, client)
  const direct = { aibotid: 'bot', chattype: 'single', from: { userid: 'a' } } as const
  const media = { url: 'https://example.invalid/media' }
  const image = { ...direct, msgid: '1', msgtype: 'image', image: media }
  const mixed = (content: string) => ({
    msg_item: [
      { msgtype: 'text', text: { content } },
      { msgtype: 'image', image: media },
    ],
  })
  const group = { ...direct, chattype: 'group', chatid: 'team', msgtype: 'mixed' } as const
  try {
    client.emit('authenticated')
    send('denied', { ...image, from: { userid: 'c' } })
    send('image', image)
    send('duplicate', image)
    send('voice', { ...direct, msgid: '2', msgtype: 'voice', voice: { content: '/stop' } })
    send('file', { ...direct, msgid: '3', msgtype: 'file', file: media })
    send('video', { ...direct, msgid: '4', msgtype: 'video', video: media })
    send('wrong', { ...group, msgid: '5', mixed: mixed('@同事 /日报') })
    send('mixed', { ...group, msgid: '6', mixed: mixed('@助手 /日报') })
    send('mention', { ...group, msgid: '7', mixed: mixed('@助手 ') })
    await router.drain()
    expect(reply.mock.calls.map(([frame]) => frame.headers.req_id)).toEqual([
      'image',
      'voice',
      'file',
      'video',
      'mixed',
      'mention',
    ])
    for (const [, , content, finish] of reply.mock.calls) {
      expect(content).toBe('当前版本仅支持文本消息，请用文字描述问题或粘贴相关内容。')
      expect(finish).toBe(true)
    }
    expect(table.size).toBe(6)
    expect(handler).not.toHaveBeenCalled()
    expect(tasks.run).not.toHaveBeenCalled()
    expect(tasks.control).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  } finally {
    close()
  }
})

test('并发重投和重启重投都只执行一次，命令、未知命令和拒绝请求不进入模型', async () => {
  const shared = memoryDomain()
  const ctx = new Context()
  ctx.provide('storageDomain', { open: async () => shared })
  const commands = createCommandRegistry()
  const controller = new AbortController()
  let attempts = 0
  const results: string[] = []
  const reply = {
    finish: async text => {
      results.push(text)
    },
    progress() {},
  } satisfies Reply
  commands.register('/日报', async event => {
    attempts++
    expect(event.groupId).toBe('team')
    await event.reply(event.args)
  })
  const init = async () =>
    new Router(
      config,
      (await openStorage(ctx)).receipts,
      { run: unexpectedTask, control: unexpectedTask },
      commands,
      controller.signal,
    )
  const router = await init()
  const msg = message('1', '@助手 /日报 本周')
  await Promise.all([router.receive(msg, reply), router.receive(msg, reply)])
  await (await init()).receive(msg, reply)
  await router.receive(message('2', '@助手 /unknown'), reply)
  await router.receive(message('3', '@助手 /日报', 'visitor'), reply)
  expect(attempts).toBe(1)
  expect(results).toStrictEqual([
    '本周',
    '未知命令。发送「菜单」查看当前操作，或发送 /help 查看全部指令。',
  ])
})

test('业务命令异常、截断和回执丢失均指向业务系统，普通任务仍可查 DSH 结果', async () => {
  const client = createClient('bot', 'test-only')
  vi.spyOn(client, 'connect').mockReturnValue(client)
  vi.spyOn(client, 'disconnect').mockImplementation(() => {})
  const send = vi.spyOn(client, 'replyStream').mockRejectedValue(new Error('missing ack'))
  const warn = vi.fn<(message: string) => void>()
  const commands = createCommandRegistry()
  const long = '日报'.repeat(5000)
  commands.register('/日报', async event => {
    if (!event.args) throw new Error('private error')
    event.progress(long)
    await event.reply(long)
  })
  const tasks = { run: vi.fn<TaskHandler['run']>(), control: vi.fn<TaskHandler['control']>() }
  const router = new Router(config, storage(), tasks, commands, new AbortController().signal)
  const close = connect(client, router, () => {}, warn)
  const receive = async (id: string, text: string) => {
    client.emit('message.text', { headers: { req_id: id }, body: frame(id, '@助手 ' + text) })
    await router.drain()
  }
  try {
    client.emit('authenticated')
    await receive('failed', '/日报')
    await receive('failed', '/日报')
    await receive('long', '/日报 今天')
    expect(tasks.run).not.toHaveBeenCalled()
    expect(tasks.control).not.toHaveBeenCalled()
    expect(
      send.mock.calls.map(([original, , , finish]) => [original.headers.req_id, finish]),
    ).toEqual([
      ['failed', true],
      ['long', false],
      ['long', true],
    ])
    expect(send.mock.calls[0][2]).toBe(
      '业务命令处理失败，请先在业务系统中核实执行结果，避免重复操作。',
    )
    for (const [, , text] of send.mock.calls.slice(1)) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20_000)
      expect(text).not.toContain('�')
      expect(text).toContain('完整内容请在业务系统中查看')
    }
    expect(warn.mock.calls.flat()).toEqual(
      Array(3).fill('业务命令回复未送达，请在业务系统中核实执行结果。'),
    )
    tasks.control.mockResolvedValue(long)
    await receive('task', '/result')
    expect(send.mock.calls.at(-1)?.[2]).toContain('完整内容请在 DSH 中查看')
    expect(warn).toHaveBeenLastCalledWith('回复未送达，用户可通过 /result 查询。')
  } finally {
    close()
  }
})

test('中文快捷指令只匹配完整消息，帮助保留业务命令，普通提问仍进入模型', async () => {
  const commands = createCommandRegistry()
  commands.register('/日报', async () => {})
  const controls: string[] = []
  const run = vi.fn<TaskHandler['run']>().mockResolvedValue('answer')
  const router = new Router(
    config,
    storage(),
    {
      run,
      async control(_, command) {
        controls.push(command)
        return 'ok'
      },
    },
    commands,
    new AbortController().signal,
  )
  const finish = vi.fn<Reply['finish']>().mockResolvedValue(undefined)
  const send = (text: string) =>
    router.receive(message(text, '@助手 ' + text), { finish, progress() {} })
  for (const text of ['帮助', '菜单', '/help']) {
    await send(text)
    const reply = finish.mock.calls.at(-1)?.[0]
    expect(reply).toContain('停止任务 /stop')
    expect(reply).toContain('/日报')
    expect(reply).not.toContain('/bind')
  }
  for (const text of [
    '新建会话',
    '开启新对话',
    '任务状态',
    '查看进度',
    '查看结果',
    '最近结果',
    '停止任务',
    '取消任务',
    '帮我分析怎样取消任务',
    '菜单设计',
  ])
    await send(text)
  expect(controls).toEqual([
    '/new',
    '/new',
    '/status',
    '/status',
    '/result',
    '/result',
    '/stop',
    '/stop',
  ])
  expect(run.mock.calls.map(([input]) => input.text)).toEqual(['帮我分析怎样取消任务', '菜单设计'])
})

test('私聊欢迎、群任务菜单与按钮仅回复原请求，冒用、伪造和重复事件无效', async () => {
  const client = createClient('bot', 'test-only')
  vi.spyOn(client, 'connect').mockReturnValue(client)
  vi.spyOn(client, 'disconnect').mockImplementation(() => {})
  const reply = vi.spyOn(client, 'reply').mockImplementation(async frame => frame)
  const task = { requestId: 'first', sessionId: 'session', afterSeq: 1 }
  const control = vi.fn<TaskHandler['control']>(async (_, command, __, options) => {
    options?.onStatus?.(task, 'running')
    return command === '/stop' ? '已请求停止当前任务。' : '任务正在执行。'
  })
  const run = vi.fn<TaskHandler['run']>(unexpectedTask)
  const router = new Router(
    config,
    storage(),
    { run, control },
    createCommandRegistry(),
    new AbortController().signal,
  )
  const warn = vi.fn<(message: string) => void>()
  const close = connect(client, router, () => {}, warn)
  const identity = {
    aibotid: 'bot',
    msgtype: 'event',
    from: { userid: 'a' },
    create_time: 1,
  } as const
  const welcome = {
    ...identity,
    msgid: 'enter',
    event: { eventtype: EventType.EnterChat },
  } as const
  const headers = { req_id: 'hello' }
  try {
    client.emit('authenticated')
    client.emit('event.enter_chat', {
      headers,
      body: { ...welcome, msgid: 'denied', from: { userid: 'c' } },
    })
    client.emit('event.enter_chat', {
      headers,
      body: { ...welcome, msgid: 'group', chattype: 'group', chatid: 'team' },
    })
    client.emit('event.enter_chat', { headers, body: welcome })
    client.emit('event.enter_chat', { headers, body: welcome })
    // Text and event identifiers are independent.
    client.emit('message.text', { headers: { req_id: 'menu' }, body: frame('enter', '@助手 菜单') })
    await router.drain()
    expect(reply).toHaveBeenCalledTimes(2)
    expect(reply).toHaveBeenCalledWith(
      { headers },
      expect.objectContaining({
        msgtype: 'template_card',
        template_card: expect.objectContaining({
          main_title: expect.objectContaining({ title: expect.stringContaining('你好') }),
          sub_title_text: expect.stringContaining('失效后请发送「菜单」'),
        }),
      }),
      WsCmd.RESPONSE_WELCOME,
    )
    const menu = reply.mock.calls.find(([frame]) => frame.headers.req_id === 'menu')?.[1]
    expect(menu).not.toHaveProperty('stream')
    expect(menu).toMatchObject({
      msgtype: 'template_card',
      template_card: {
        card_type: 'button_interaction',
        source: { desc: '5 分钟内仅可操作一次' },
        main_title: { title: '本次任务操作' },
        sub_title_text: '发卡时任务正在执行。\n失效后请发送「菜单」获取新卡。',
        button_list: [{ key: 'status', text: '查看进度' }, { key: 'stop' }],
      },
    })
    const id = (menu as { template_card: { task_id: string } }).template_card.task_id
    const press = (msgid: string, userid: string, key: string, chatid = 'team', cardId = id) => {
      const action = { event_key: key, task_id: cardId }
      const event = {
        eventtype: EventType.TemplateCardEvent,
        ...(msgid === 'ok' ? { template_card_event: action } : action),
      } as const
      client.emit('event.template_card_event', {
        headers: { req_id: msgid },
        body: { ...identity, msgid, chatid, chattype: 'group', from: { userid }, event },
      })
    }
    press('other', 'b', 'stop')
    press('denied', 'a', 'stop', 'forbidden')
    press('fake', 'a', 'new')
    press('ok', 'a', 'stop')
    press('again', 'a', 'stop')
    await router.drain()
    expect(control.mock.calls.map(call => call[1])).toEqual(['/status', '/stop'])
    expect(control.mock.calls[1][3]?.target).toEqual(task)
    expect(reply).toHaveBeenCalledTimes(3)
    expect(reply.mock.calls[2]).toEqual([
      { headers: { req_id: 'ok' } },
      {
        response_type: 'update_template_card',
        userids: ['a'],
        template_card: {
          card_type: 'text_notice',
          task_id: id,
          card_action: { type: 1, url: 'https://github.com/xing-labs/dsh-wecom-channel#readme' },
          main_title: { title: '操作结果' },
          sub_title_text: '已请求停止当前任务。',
        },
      },
      WsCmd.RESPONSE_UPDATE,
    ])
    expect(run).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    const flat = {
      ...identity,
      msgid: 'flat',
      event: { eventtype: 'template_card_event', task_id: id, event_key: 'status' },
    }
    expect(parseInteraction(flat)).toMatchObject({ kind: 'click', key: 'status', cardId: id })
    expect(parseInteraction({ ...flat, chattype: 'group' })).toBeUndefined()
    expect(parseInteraction({ ...flat, event: { ...flat.event, task_id: '' } })).toBeUndefined()

    // A late callback may update the sender's original card, never the group or an earlier result.
    vi.useFakeTimers({ toFake: ['Date'] })
    client.emit('message.text', { headers, body: frame('second', '@助手 菜单') })
    await router.drain()
    const second = reply.mock.calls.at(-1)?.[1] as { template_card: { task_id: string } }
    const expired = second.template_card.task_id
    vi.setSystemTime(Date.now() + 300_000)
    reply.mockClear()
    control.mockClear()
    press('used', 'a', 'stop')
    press('late', 'a', 'stop', 'team', expired)
    press('retry', 'a', 'stop', 'team', expired)
    await router.drain()
    expect(control).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      { headers: { req_id: 'late' } },
      {
        response_type: 'update_template_card',
        userids: ['a'],
        template_card: expect.objectContaining({
          task_id: expired,
          card_type: 'text_notice',
          sub_title_text: '卡片已过期，请发送「菜单」获取新卡。',
        }),
      },
      WsCmd.RESPONSE_UPDATE,
    )
  } finally {
    vi.useRealTimers()
    close()
  }
})

test('同一会话排队，其他成员独立执行，停止和查询可以在任务运行期间到达', async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  const calls: string[] = []
  const router = new Router(
    config,
    storage(),
    {
      async run(input) {
        calls.push(input.text)
        if (input.text === 'first') await promise
        return 'ok'
      },
      async control(_, command) {
        calls.push(command)
        return 'ok'
      },
    },
    createCommandRegistry(),
    new AbortController().signal,
  )
  const reply = { finish: async () => {}, progress() {} }
  const send = (id: string, text: string, who?: string) =>
    router.receive(message(id, '@助手 ' + text, who), reply)
  const first = send('1', 'first')
  const second = send('2', 'second')
  await setImmediate()
  await send('3', 'separate', 'b')
  await send('4', '/new')
  await send('5', '/status')
  await send('6', '/stop')
  expect(calls).toStrictEqual(['first', 'separate', '/status', '/stop'])
  resolve()
  await Promise.all([first, second])
  expect(calls.at(-1)).toBe('second')
})

test('长任务十秒后只附一次操作卡，保留最新进度，短任务不附卡，过期点击只提示一次', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const finish = Promise.withResolvers<string>()
  const task = { requestId: 'long', sessionId: 'session', afterSeq: 1 }
  const controller = new AbortController()
  const control = vi.fn<TaskHandler['control']>(unexpectedTask)
  const router = new Router(
    config,
    storage(),
    {
      async run(input, progress, _, __, accepted) {
        accepted?.(task)
        if (input.text === 'short') return 'done'
        progress('最新内容')
        return finish.promise
      },
      control,
    },
    createCommandRegistry(),
    controller.signal,
  )
  const sent: { id: string; text: string; card?: ActionCard }[] = []
  const stream = () =>
    streamReply(
      async (id, text, _, card) => {
        sent.push({ id, text, card })
      },
      () => {},
    )
  try {
    await router.receive(message('short', '@助手 short'), stream())
    const job = router.receive(message('long', '@助手 long'), stream())
    await vi.advanceTimersByTimeAsync(9999)
    expect(sent.filter(frame => frame.card)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    const latest = sent.at(-1)
    expect(sent.at(-2)).toMatchObject({ text: '最新内容', card: undefined })
    expect(latest).toMatchObject({
      text: '',
      card: {
        title: '本次任务操作',
        buttons: [{ key: 'status', text: '查看进度' }, { key: 'stop' }],
      },
    })
    assert.isDefined(latest?.card)
    finish.resolve('final')
    await job
    expect(sent.at(-1)).toEqual({ id: latest.id, text: 'final', card: undefined })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(sent.filter(frame => frame.card)).toHaveLength(1)
    const respond = vi.fn<Reply['finish']>().mockResolvedValue(undefined)
    const cardId = latest.card.id
    const click = (id: string, member = 'a', key = 'stop') =>
      router.interact(
        { ...message(id, 'click', member), kind: 'click', key, cardId },
        respond,
        Date.now(),
        controller.signal,
      )
    await click('other', 'b')
    await click('forged', 'a', 'new')
    expect(respond).not.toHaveBeenCalled()
    await Promise.all([click('old'), click('again', 'a', 'status')])
    expect(respond).toHaveBeenCalledExactlyOnceWith('卡片已过期，请发送「菜单」获取新卡。')
    expect(control).not.toHaveBeenCalled()
  } finally {
    finish.resolve('final')
    vi.useRealTimers()
  }
})

test('长任务卡片单独回复原请求，卡片发送失败仍能发送待发进度和最终文本', async () => {
  const client = createClient('bot', 'test-only')
  vi.spyOn(client, 'connect').mockReturnValue(client)
  vi.spyOn(client, 'disconnect').mockImplementation(() => {})
  const headers = { req_id: 'pending' }
  const send = vi.spyOn(client, 'reply').mockImplementation(async (original, body) => {
    if (body.msgtype === 'template_card') throw new Error('lost acknowledgement')
    return original
  })
  const warn = vi.fn<(message: string) => void>()
  const card: ActionCard = {
    id: 'one',
    title: '本次任务操作',
    description: '可停止任务',
    buttons: [{ key: 'stop', text: '停止本次任务' }],
  }
  const done = Promise.withResolvers<void>()
  const close = connect(
    client,
    {
      async receive(_, reply) {
        reply.progress('正在处理')
        reply.progress('最新进度')
        reply.attach?.(card)
        reply.attach?.(card)
        await done.promise
        await reply.finish('完成')
      },
    },
    () => {},
    warn,
  )
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    client.emit('authenticated')
    client.emit('message.text', { headers, body: frame('pending', '@助手 提问') })
    await vi.advanceTimersByTimeAsync(800)
    done.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(send.mock.calls.map(([original]) => original)).toEqual(Array(4).fill({ headers }))
    const stream = { id: expect.any(String), finish: false }
    expect(send.mock.calls.map(([, body]) => body)).toMatchObject([
      { msgtype: 'stream', stream: { ...stream, content: '正在处理' } },
      {
        msgtype: 'template_card',
        template_card: { task_id: 'one', button_list: [{ key: 'stop' }] },
      },
      { msgtype: 'stream', stream: { ...stream, content: '最新进度' } },
      { msgtype: 'stream', stream: { ...stream, finish: true, content: '完成' } },
    ])
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    done.resolve()
    close()
    vi.useRealTimers()
  }
})

test('流式更新共用 ID，丢失回执不会重复完成，截断按 UTF-8 处理', async () => {
  let warnings = 0
  const frames: { id: string; text: string; finish: boolean }[] = []
  const reply = streamReply(
    async (id, text, finish) => {
      frames.push({ id, text, finish })
      if (finish) throw new Error('missing ack')
    },
    () => {
      warnings++
    },
  )
  reply.progress('已受理')
  await reply.finish('测试'.repeat(5000))
  await reply.finish('重复')
  expect(frames.map(frame => frame.finish)).toStrictEqual([false, true])
  expect(frames[0].id).toBe(frames[1].id)
  expect(Buffer.byteLength(frames[1].text)).toBeLessThanOrEqual(20_000)
  expect(frames[1].text).not.toContain('�')
  expect(warnings).toBe(1)
})

test('仅回复本次连接收到的请求，连接被抢占后停止受理，卸载清理监听', async () => {
  const states: ConnectionState[] = []
  const requests: string[] = []
  const replies: Reply[] = []
  const client = createClient('bot', 'test-only')
  vi.spyOn(client, 'connect').mockReturnValue(client)
  vi.spyOn(client, 'disconnect').mockImplementation(() => {
    client.emit('disconnected', 'closed')
  })
  vi.spyOn(client, 'replyStream').mockImplementation(async frame => {
    requests.push(frame.headers.req_id)
    return frame
  })
  const router = new Router(
    config,
    storage(),
    { run: unexpectedTask, control: unexpectedTask },
    createCommandRegistry(),
    new AbortController().signal,
  )
  vi.spyOn(router, 'receive').mockImplementation(async (_, reply) => {
    replies.push(reply)
  })
  const close = connect(
    client,
    router,
    state => states.push(state),
    () => {},
  )
  const send = (id: string) =>
    client.emit('message.text', { headers: { req_id: id }, body: frame(id, '@助手 问题') })
  send('before-auth')
  client.emit('authenticated')
  send('old')
  client.emit('disconnected', 'lost')
  client.emit('reconnecting', 1)
  client.emit('authenticated')
  send('new')
  expect(replies).toHaveLength(2)
  await replies[0].finish('旧请求')
  await replies[1].finish('新请求')
  expect(requests).toStrictEqual(['new'])
  client.emit('event.disconnected_event', { headers: { req_id: 'conflict' } })
  client.emit('disconnected', 'conflict')
  send('other-host')
  expect(replies).toHaveLength(2)
  expect(states.at(-1)).toBe('conflict')
  close()
  expect(states.at(-1)).toBe('disabled')
  expect(client.eventNames()).toStrictEqual([])
})

test('同一会话超过容量立即拒绝，排队超时后不再发起模型任务', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const first = Promise.withResolvers<void>()
  const calls: string[] = []
  const replies: string[] = []
  const router = new Router(
    config,
    storage(),
    {
      async run(input) {
        calls.push(input.text)
        await first.promise
        return 'done'
      },
      control: unexpectedTask,
    },
    createCommandRegistry(),
    new AbortController().signal,
  )
  const send = (id: number) =>
    router.receive(message(String(id), '@助手 ' + id), {
      progress() {},
      finish: async text => {
        replies.push(text)
      },
    })
  try {
    const jobs = Array.from({ length: limits.perConversation + 1 }, (_, i) => send(i))
    await setImmediate()
    expect(router.counts).toEqual({ running: 1, queued: limits.perConversation })
    await send(99)
    expect(replies[0]).toContain('未提交')
    await vi.advanceTimersByTimeAsync(workWindowMs)
    expect(router.counts.queued).toBe(0)
    expect(replies.slice(1)).toHaveLength(limits.perConversation)
    first.resolve()
    await Promise.all(jobs)
    expect(calls).toEqual(['0'])
  } finally {
    first.resolve()
    vi.useRealTimers()
  }
})

test('跨会话限制总并发和等待数，取消后清空等待队列', async () => {
  const controller = new AbortController()
  const queue = new ConversationQueue()
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const submit = async (key: string) => {
    using request = new RequestContext(key, controller.signal)
    return await queue.schedule(
      key,
      request,
      async () => {
        started.push(key)
        await gate.promise
      },
      () => {},
    )
  }
  const jobs = Array.from({ length: limits.concurrent + limits.waiting }, (_, i) =>
    submit(String(i)),
  )
  expect(started).toHaveLength(limits.concurrent)
  expect(await submit('overflow')).toBe('full')
  controller.abort()
  gate.resolve()
  const results = await Promise.all(jobs)
  expect(results.filter(value => value === 'expired')).toHaveLength(limits.waiting)
  expect(queue.counts).toEqual({ running: 0, queued: 0 })
})

test('业务命令超时或热重载后立即结束等待，丢弃迟到的回复', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    for (const unload of [true, false]) {
      const controller = new AbortController()
      const registry = createCommandRegistry()
      const pending = Promise.withResolvers<void>()
      const received = Promise.withResolvers<CommandEvent>()
      const replies: string[] = []
      registry.register('/slow', async event => {
        received.resolve(event)
        await pending.promise
        event.progress('late')
        await event.reply('late')
      })
      const router = new Router(
        config,
        storage(),
        { run: unexpectedTask, control: unexpectedTask },
        registry,
        controller.signal,
      )
      const job = router.receive(message('1', '@助手 /slow'), {
        progress: text => replies.push(text),
        finish: async text => {
          replies.push(text)
        },
      })
      const event = await received.promise
      if (unload) controller.abort()
      else await vi.advanceTimersByTimeAsync(event.deadline - Date.now())
      await Promise.all([job, router.drain()])
      expect(event.signal.aborted).toBe(true)
      pending.resolve()
      await setImmediate()
      expect(replies).toEqual(unload ? [] : ['命令处理超时，请检查业务系统中的执行结果。'])
    }
  } finally {
    vi.useRealTimers()
  }
})

test('注销业务命令会清理限频或等待上一条回执的进度', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    for (const blocked of [false, true]) {
      const commands = createCommandRegistry()
      const router = new Router(
        config,
        storage(),
        { run: unexpectedTask, control: unexpectedTask },
        commands,
        new AbortController().signal,
      )
      const ack = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<void>()
      const frames: string[] = []
      const reply = streamReply(
        async (_, text) => {
          frames.push(text)
          if (blocked) await ack.promise
        },
        () => {},
      )
      const unregister = commands.register('/wait', async event => {
        event.progress('已送出')
        event.progress('待发送')
        await pending.promise
      })
      const job = router.receive(message('1', '@助手 /wait'), reply)
      await vi.advanceTimersByTimeAsync(100)
      unregister()
      await job
      expect(vi.getTimerCount()).toBe(0)
      ack.resolve()
      pending.resolve()
      await vi.advanceTimersByTimeAsync(1000)
      expect(frames).toEqual(['已送出'])
    }
  } finally {
    vi.useRealTimers()
  }
})

test('限频期间保留最后一条审批进度，最终回复抢先发出时撤销待发进度', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const frames: string[] = []
    const reply = streamReply(
      async (_, text) => frames.push(text),
      () => {},
    )
    reply.progress('正在处理')
    await vi.advanceTimersByTimeAsync(100)
    reply.progress('工具调用')
    reply.progress('等待审批')
    await vi.advanceTimersByTimeAsync(699)
    expect(frames).toEqual(['正在处理'])
    await vi.advanceTimersByTimeAsync(1)
    expect(frames).toEqual(['正在处理', '等待审批'])
    reply.progress('草稿')
    await reply.finish('最终结果')
    await vi.advanceTimersByTimeAsync(1000)
    expect(frames).toEqual(['正在处理', '等待审批', '最终结果'])
  } finally {
    vi.useRealTimers()
  }
})

test('回执延迟时最终答案替换全部未发送的进度', async () => {
  const ack = Promise.withResolvers<void>()
  const frames: string[] = []
  const reply = streamReply(
    async (_, text) => {
      frames.push(text)
      await ack.promise
    },
    () => {},
  )
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    for (const text of ['A', 'B', 'C']) {
      vi.setSystemTime(Date.now() + 900)
      reply.progress(text)
    }
    const done = reply.finish('final')
    ack.resolve()
    await done
    expect(frames).toEqual(['A', 'final'])
  } finally {
    vi.useRealTimers()
  }
})

test('重载后仅重新受理原会话未提交的排队消息，运行中和完成后均去重', async () => {
  const ctx = new Context()
  const data = memoryDomain()
  ctx.provide('storageDomain', { open: async () => data })
  const gate = Promise.withResolvers<void>()
  const calls: string[] = []
  const run: TaskHandler['run'] = async ({ text }, _, request, receipt) => {
    request.check()
    await receipt.mark('submitting')
    await receipt.mark('accepted')
    calls.push(text)
    if (text === 'first') await gate.promise
    return 'ok'
  }
  const start = async (signal: AbortSignal, options = config) =>
    new Router(
      options,
      (await openStorage(ctx)).receipts,
      { run, control: unexpectedTask },
      createCommandRegistry(),
      signal,
    )
  const controller = new AbortController()
  const router = await start(controller.signal)
  const reply = { progress() {}, finish: async () => {} }
  const second = message('2', '@助手 second')
  const initial = message('1', '@助手 first')
  const first = router.receive(initial, reply)
  const queued = router.receive(second, reply)
  await setImmediate()
  await router.receive(second, reply)
  expect(router.counts.queued).toBe(1)
  controller.abort()
  gate.resolve()
  await Promise.all([first, queued, router.drain()])
  expect(calls).toEqual(['first'])
  expect(data.table('receipts').get(accepted(second).messageId)).toMatchObject({
    state: 'not-submitted',
    reason: 'shutdown',
  })
  const signal = new AbortController().signal
  const other = await start(signal, { ...config, workspaceId: 'another' })
  await other.receive(second, reply)
  expect(calls).toEqual(['first'])
  const next = await start(signal)
  await next.receive(initial, reply)
  await next.receive(second, reply)
  await next.receive(second, reply)
  expect(calls).toEqual(['first', 'second'])
})

test('单独卸载业务插件中止运行中的命令，重名的新注册独立生效', async () => {
  const ctx = new Context()
  const commands = createCommandRegistry()
  const router = new Router(
    config,
    storage(),
    { run: unexpectedTask, control: unexpectedTask },
    commands,
    new AbortController().signal,
  )
  const received = Promise.withResolvers<CommandEvent>()
  const pending = Promise.withResolvers<void>()
  const replies: string[] = []
  const reply = {
    progress: (text: string) => replies.push(text),
    finish: async (text: string) => {
      replies.push(text)
    },
  }
  const consumer = ctx.plugin({
    name: 'consumer',
    apply(host) {
      host.effect(() =>
        commands.register('/wait', async event => {
          received.resolve(event)
          await pending.promise
          event.progress('late')
          await event.reply('late')
        }),
      )
    },
  })
  await consumer.await()
  const msg = message('1', '@助手 /wait')
  const job = router.receive(msg, reply)
  const event = await received.promise
  await consumer.dispose()
  commands.register('/wait', event => event.reply('new'))
  try {
    expect(event.signal.aborted).toBe(true)
    expect(event.requestId).toBe(accepted(msg).messageId)
    await job
    expect(router.counts.running).toBe(0)
    await router.receive(message('2', '@助手 /wait'), reply)
  } finally {
    pending.resolve()
    await job
  }
  await setImmediate()
  expect(replies).toEqual(['new'])
})

test('控制请求计入诊断，查询满载时仍能停止，超过各自上限立即拒绝', async () => {
  const gate = Promise.withResolvers<void>()
  const calls: string[] = []
  const responses: string[] = []
  const router = new Router(
    config,
    storage(),
    {
      run: unexpectedTask,
      async control(_, cmd) {
        calls.push(cmd)
        await gate.promise
        return 'ok'
      },
    },
    createCommandRegistry(),
    new AbortController().signal,
  )
  const send = (id: string, cmd: string) =>
    router.receive(message(id, '@助手 ' + cmd), {
      progress() {},
      finish: async text => {
        responses.push(text)
      },
    })
  const queries = Array.from({ length: limits.queries }, (_, index) =>
    send(String(index), '/result'),
  )
  await setImmediate()
  expect(router.counts.running).toBe(limits.queries)
  await send('more', '/status')
  const stop = send('stop', '/stop')
  await setImmediate()
  expect(router.counts.running).toBe(limits.queries + 1)
  await send('more-stop', '/stop')
  expect(responses.filter(text => text.includes('过多'))).toHaveLength(2)
  expect(calls.at(-1)).toBe('/stop')
  gate.resolve()
  await Promise.all([...queries, stop])
  expect(router.counts.running).toBe(0)
})

test('卸载时卡住的写入最多占用五秒排空时间', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const gate = Promise.withResolvers<undefined>()
  try {
    const controller = new AbortController()
    const router = new Router(
      config,
      { claim: () => gate.promise },
      { run: unexpectedTask, control: unexpectedTask },
      createCommandRegistry(),
      controller.signal,
    )
    const done = vi.fn<() => void>()
    const job = router
      .receive(message('1', '@助手 test'), { progress() {}, finish: unexpectedTask })
      .then(done)
    controller.abort()
    const drain = router.drain()
    await vi.advanceTimersByTimeAsync(4999)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([drain, job])
    expect(done).toHaveBeenCalledOnce()
  } finally {
    gate.resolve(undefined)
    vi.useRealTimers()
  }
})

test('写入去重记录超时后及时结束，迟到的写入不能触发任务或在重启后重试', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const gate = Promise.withResolvers<void>()
  try {
    const table = memoryTable<ReceiptRow>()
    const put = table.put
    vi.spyOn(table, 'put').mockImplementationOnce(async (key, row) => {
      await gate.promise
      await put(key, row)
    })
    const run = vi.fn<TaskHandler['run']>()
    const finish = vi.fn<Reply['finish']>().mockResolvedValue(undefined)
    const router = new Router(
      config,
      new ReceiptStore(table),
      { run, control: unexpectedTask },
      createCommandRegistry(),
      new AbortController().signal,
    )
    const msg = message('slow', '@助手 test')
    const job = router.receive(msg, { progress() {}, finish }, Date.now() - workWindowMs + 10)
    await vi.advanceTimersByTimeAsync(11)
    expect(finish).toHaveBeenCalledWith(expect.stringContaining('未提交'))
    await job
    gate.resolve()
    await setImmediate()
    expect(run).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledOnce()
    expect(table.get(accepted(msg).messageId)).toMatchObject({
      state: 'not-submitted',
      reason: 'expired',
    })
    expect(await new ReceiptStore(table).claim(accepted(msg), false)).toBeUndefined()
  } finally {
    gate.resolve()
    vi.useRealTimers()
  }
})
