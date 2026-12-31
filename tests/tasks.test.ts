import { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { setImmediate } from 'node:timers/promises'
import type {
  SessionAssistantStreamFrame,
  SessionCreateValue,
  SessionEventEntry,
  SessionFollowFrame,
  SessionState,
  SessionWireEvent,
} from '@deepseek-ai/dsh-api-session-controller'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { assert, expect, test, vi } from 'vitest'
import type { Incoming, Control, Reply } from '../src/contracts/channel.ts'
import { RequestContext, workWindowMs } from '../src/contracts/request.ts'
import type { Binding } from '../src/contracts/session.ts'
import { Router } from '../src/channel/router.ts'
import { authorize } from '../src/channel/authorization.ts'
import { createCommandRegistry } from '../src/channel/commands.ts'
import { TaskService } from '../src/session/tasks.ts'
import { Turn } from '../src/dsh/turn.ts'
import { DshSessionGateway } from '../src/dsh/gateway.ts'
import { BindingRepository } from '../src/storage/bindings.ts'
import { openStorage } from '../src/storage/domain.ts'
import { ReceiptStore, type ReceiptRow } from '../src/storage/receipts.ts'
import { config, memoryTable, provideModels } from './fixtures.ts'

type SessionApi = Context['sessionController']
const sessionId = 'session' as SessionCreateValue['sessionId']
const task = { sessionId, requestId: 'request', afterSeq: 5 } satisfies Binding
const start = { time: 0, seq: 6, type: 'turn/start', data: { turn: 3 } }
const user = {
  time: 0,
  seq: 7,
  type: 'user/message',
  data: { source: { kind: 'user', rpcId: 'request' } },
}
const assistant = {
  time: 0,
  seq: 8,
  type: 'assistant/message',
  data: {
    turn: 3,
    message: {
      content: [
        { type: 'reasoning', text: 'private' },
        { type: 'text', text: 'answer' },
      ],
    },
  },
}
const end = { time: 0, seq: 9, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }

function incoming(messageId: string, text = '追问') {
  return {
    conversation: 'key',
    text,
    messageId,
    userId: 'a',
    groupId: undefined,
  } satisfies Incoming
}

function lastSeq(events: SessionWireEvent[]) {
  return events.at(-1)?.seq ?? task.afterSeq
}

function snapshot(events: SessionWireEvent[], agentPreset = config.agentPreset) {
  const cursor = lastSeq(events)
  const projections = {
    kind: 'sequenced',
    asOfSeq: cursor,
    values: { agentPreset },
  } as const
  return {
    type: 'snapshot',
    header: { version: 1, id: sessionId, createdAt: 0, isSeeded: false },
    records: events.map((event): SessionEventEntry => ({ type: 'event', event })),
    cursor,
    hasMore: false,
    projections,
  } satisfies SessionFollowFrame
}

function state(cursor: number, running: boolean) {
  return { cursor, active: true, running, queue: [], pendingInput: [] } satisfies SessionState
}

function makeTasks(
  ctx: Context,
  bindings: ReturnType<typeof memoryTable<Binding>>,
  preset = config.agentPreset,
  model: Partial<Pick<typeof config, 'modelProvider' | 'modelId' | 'reasoningEffort'>> = {},
) {
  const gateway = new DshSessionGateway(ctx, { ...config, agentPreset: preset, ...model })
  const service = new TaskService(gateway, new BindingRepository(bindings))
  const rows = memoryTable<ReceiptRow>()
  const receipts = new ReceiptStore(rows)
  const parent = new AbortController()
  return {
    rows,
    service,
    gateway,
    async run(input: Incoming, progress: (text: string) => void, deadline?: number) {
      using request = new RequestContext(input.messageId, parent.signal, Date.now(), deadline)
      const record = await receipts.claim(input, false)
      assert.isDefined(record)
      return await service.run(input, progress, request, record)
    },
    async control(key: string, command: Control, deadline?: number) {
      using request = new RequestContext('control', parent.signal, Date.now(), deadline)
      return await service.control({ ...incoming('control'), conversation: key }, command, request)
    },
  }
}

function taskContext() {
  const ctx = new Context()
  const defaults = provideModels(ctx)
  const archivedSessionIds: string[] = []
  ctx.provide('workspaceRegistry', {
    get: (id: string) => ({ id, sessionIds: [sessionId] }),
    archivedSessionIds,
  })
  return { ctx, archivedSessionIds, defaults }
}

test('普通消息中的 DSH 会话引用在创建或复用会话前被拒绝，原绑定保持不变', async () => {
  const { ctx } = taskContext()
  const create = vi.fn<SessionApi['create']>().mockResolvedValue({ sessionId })
  const projections = vi.fn<SessionApi['projections']>().mockResolvedValue(null)
  const prompt = vi.fn<SessionApi['prompt']>()
  ctx.provide('sessionController', { create, projections, prompt })
  const uri = 'dsh-session:' + Buffer.from(JSON.stringify('other')).toString('base64url')
  for (const { preset, text, previous } of [
    { preset: config.agentPreset, text: '总结 ' + uri, previous: undefined },
    { preset: 'custom', text: `请查看 @[资料](${uri})`, previous: task },
  ]) {
    const bindings = memoryTable<Binding>(previous ? [['key', previous]] : [])
    const tasks = makeTasks(ctx, bindings, preset)
    expect(await tasks.run(incoming('ref', text), () => {})).toContain('会话引用')
    expect(tasks.rows.get('ref')).toMatchObject({ state: 'not-submitted', reason: 'rejected' })
    expect(bindings.get('key')).toEqual(previous)
  }
  expect(create).not.toHaveBeenCalled()
  expect(projections).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

test('先绑定工作区与预设再入队，恢复会话后可切换企微模型并重新跟随 DSH', async () => {
  const bindings = memoryTable<Binding>()
  const history: SessionWireEvent[] = []
  const prompts: string[] = []
  let created = 0
  const { ctx, defaults } = taskContext()
  const resolve = vi.spyOn(ctx.llm, 'resolveCallConfig')
  const select = vi.fn<(route: typeof defaults) => void>(route => {
    history.push({ time: 0, type: 'model/selection', seq: lastSeq(history) + 1, data: route })
  })
  const agent = {
    session: {
      get seq() {
        return lastSeq(history) + 1
      },
    },
    model: { select },
  }
  const agents = new Map([[sessionId, agent]])
  ctx.provide('agents', agents)
  ctx.provide(
    'sessionController',
    Object.assign(
      {
        async create(options) {
          expect(options).toStrictEqual({ workspaceId: 'work', agentPreset: 'wecom-channel' })
          created++
          return { sessionId, agentPreset: options.agentPreset }
        },
        state: async () => state(lastSeq(history), false),
        projections: async () => snapshot(history).projections,
        events: async () => snapshot(history),
        async prompt({ sessionId, mode, requestId, content }) {
          expect(mode).toBe('queue')
          expect(bindings.get('key')).toMatchObject({
            pending: true,
            sessionId,
            requestId,
            afterSeq: lastSeq(history),
          })
          assert(content[0].type === 'text')
          prompts.push(content[0].text)
          const source = { kind: 'user', rpcId: requestId }
          for (const event of [start, { ...user, data: { source } }, assistant, end])
            history.push({ ...event, seq: lastSeq(history) + 1 })
          return { accepted: true }
        },
        async *follow({ assistantStream }) {
          expect(assistantStream).toBe(true)
          yield snapshot(history)
        },
      } satisfies Pick<
        SessionApi,
        'create' | 'state' | 'projections' | 'events' | 'prompt' | 'follow'
      >,
      {
        async resolveAgent() {
          if (!agents.has(sessionId)) {
            history.push({ time: 0, type: 'session/resumed', seq: lastSeq(history) + 1, data: {} })
            agents.set(sessionId, agent)
          }
          return { agent }
        },
      },
    ),
  )
  const tasks = makeTasks(ctx, bindings)
  const model = { modelProvider: 'custom', modelId: 'selected' }
  const fixed = makeTasks(ctx, bindings, config.agentPreset, model)
  const high = makeTasks(ctx, bindings, config.agentPreset, {
    ...model,
    reasoningEffort: 'high',
  })
  for (const [text, service, afterSeq] of [
    ['first', tasks, 6],
    ['second', high, 12],
    ['third', fixed, 17],
    ['fourth', tasks, 22],
  ] as const) {
    const result = await service.run(incoming(text, text), () => {})
    expect(result).toBe('answer')
    expect(bindings.get('key')).toEqual({
      sessionId: 'session',
      requestId: text,
      afterSeq,
    })
    if (text === 'first') agents.clear()
    if (text === 'second') Object.assign(defaults, { model: 'latest', reasoningEffort: 'low' })
  }
  expect(created).toBe(1)
  expect(prompts).toStrictEqual(['first', 'second', 'third', 'fourth'])
  const selections = [
    { provider: 'host', model: 'first' },
    { provider: 'custom', model: 'selected', reasoningEffort: 'high' },
    { provider: 'custom', model: 'selected' },
    { provider: 'host', model: 'latest', reasoningEffort: 'low' },
  ]
  expect(select.mock.calls.flat()).toStrictEqual(selections)
  expect(resolve.mock.calls.map(([selection]) => selection)).toStrictEqual(selections)
  resolve.mockRejectedValueOnce(new Error('unsupported effort'))
  expect(await high.run(incoming('unsupported'), () => {})).toContain('推理等级')
  expect(select).toHaveBeenCalledTimes(4)
  const stale = makeTasks(ctx, bindings, config.agentPreset, {
    modelProvider: 'other',
    modelId: 'selected',
  })
  expect(await stale.run(incoming('missing'), () => {})).toContain('模型不可用')
  expect(prompts).toHaveLength(4)
  expect(await stale.control('key', '/result')).toBe('answer')
})

function fixture(events: SessionWireEvent[], preset = config.agentPreset) {
  const cancellations: string[] = []
  const { ctx, archivedSessionIds } = taskContext()
  const agent = { status: 'running', session: { seq: lastSeq(events) + 1 }, model: { select() {} } }
  ctx.provide('agents', new Map([[sessionId, agent]]))
  const api: Pick<SessionApi, 'projections' | 'state' | 'events' | 'cancel' | 'prompt' | 'follow'> =
    {
      projections: async () => snapshot(events, preset).projections,
      state: async () => state(lastSeq(events), agent.status === 'running'),
      events: async ({ beforeSeq }) => {
        const cut = events.filter(e => beforeSeq === undefined || e.seq < beforeSeq)
        const records = snapshot(cut.slice(-2)).records
        return { cursor: lastSeq(events), records, hasMore: cut.length > 2 }
      },
      cancel: input => {
        cancellations.push(input.sessionId)
        return { accepted: true }
      },
      async prompt() {
        throw new Error('Unexpected prompt')
      },
      async *follow() {
        yield snapshot(events)
      },
    }
  ctx.provide('sessionController', Object.assign(api, { resolveAgent: async () => ({ agent }) }))
  const bindings = memoryTable<Binding>([['key', task]])
  const tasks = makeTasks(ctx, bindings, preset)
  return { tasks, agent, cancellations, api, archivedSessionIds, bindings }
}

function menuFixture(events: SessionWireEvent[]) {
  const setup = fixture(events)
  const controller = new AbortController()
  const router = new Router(
    config,
    new ReceiptStore(memoryTable<ReceiptRow>()),
    setup.tasks.service,
    createCommandRegistry(),
    controller.signal,
  )
  const identity = { botId: 'bot', chatType: 'single', userId: 'a' } as const
  const menu = { ...identity, messageId: 'menu', text: '菜单' }
  const input = authorize(config, menu)
  assert.isDefined(input)
  const finish = vi.fn<Reply['finish']>().mockResolvedValue(undefined)
  const show = async (messageId: string) => {
    await router.receive({ ...menu, messageId }, { finish, progress() {}, attach() {} })
    const card = finish.mock.calls.at(-1)?.[1]
    assert.isDefined(card)
    return card
  }
  const click = async (cardId: string, key: string, signal = controller.signal) => {
    await router.interact(
      { ...identity, messageId: cardId, kind: 'click', cardId, key },
      finish,
      Date.now(),
      signal,
    )
    return finish.mock.calls.at(-1)?.[0]
  }
  const send = (text: string) =>
    router.receive({ ...identity, text, messageId: text }, { finish, progress() {} })
  return { ...setup, input, show, click, finish, send }
}

test('新任务执行时旧卡的新建会话按钮只提示刷新菜单，手动 /new 仍提示忙碌', async () => {
  const { tasks, api, agent, bindings, input, show, send, click, finish, cancellations } =
    menuFixture([start, user, assistant, end])
  agent.status = 'idle'
  await bindings.put(input.conversation, task)
  const old = await show('old')
  api.prompt = async () => ({ accepted: true })
  const gate = Promise.withResolvers<undefined>()
  vi.spyOn(tasks.gateway, 'follow').mockReturnValueOnce(gate.promise)
  const job = send('新任务')
  try {
    await setImmediate()
    const next = bindings.get(input.conversation)
    assert.isDefined(next)
    expect(next.requestId).not.toBe(task.requestId)
    expect(await click(old.id, 'new')).toBe('任务已变化，未切换会话。请发送「菜单」查看最新状态。')
    await send('/new')
    expect(finish.mock.calls.at(-1)?.[0]).toContain('任务仍在执行或排队')
    expect(bindings.get(input.conversation)).toEqual(next)
    expect(cancellations).toHaveLength(0)
  } finally {
    gate.resolve(undefined)
    await job
  }
})

test('菜单按钮只对原任务生效，任务更换后旧卡不能停止、取回或重置新任务', async () => {
  const events: SessionWireEvent[] = [start, user]
  const { agent, bindings, cancellations, input, show, click } = menuFixture(events)
  const empty = await show('empty')
  expect(empty.buttons.map(button => button.key)).toEqual(['help'])
  expect(empty.detail).toContain('还没有任务')
  expect(bindings.get(input.conversation)).toBeUndefined()
  await bindings.put(input.conversation, task)
  const running = await show('running')
  expect(running.buttons.map(button => button.key)).toEqual(['status', 'stop'])
  const next = { ...task, requestId: 'next' }
  await bindings.put(input.conversation, next)
  expect(await click(running.id, 'stop')).toContain('任务已变化，未停止当前任务')
  expect(cancellations).toHaveLength(0)
  await bindings.put(input.conversation, task)
  events.push(assistant, end)
  agent.status = 'idle'
  agent.session.seq = end.seq + 1
  const first = await show('first')
  expect(first.buttons.map(button => button.key)).toEqual(['result', 'new'])
  expect(await click(first.id, 'result')).toBe('answer')
  const old = await show('old')
  const result = await show('result')
  await bindings.put(input.conversation, next)
  expect(await click(old.id, 'new')).toContain('任务已变化')
  expect(await click(result.id, 'result')).toContain('任务已变化')
  expect(bindings.get(input.conversation)).toEqual(next)
  await bindings.put(input.conversation, task)
  const reset = await show('reset')
  expect(await click(reset.id, 'new')).toContain('已切换到新会话')
  expect(bindings.get(input.conversation)).toBeUndefined()
})

test.each([
  ['completed', '任务已完成', '已完成，无需停止'],
  ['aborted', '任务已停止', '已停止，无需重复操作'],
  ['interrupted', '任务已中断', '已中断，无需停止'],
  ['error', '任务执行失败', '执行失败，无需停止'],
  ['unknown', '任务已结束', '已结束，无需停止'],
])('任务以 %s 结束后，菜单和原停止按钮反映实际状态，不再取消', async (kind, title, feedback) => {
  const events: SessionWireEvent[] = [start, user]
  const { agent, bindings, cancellations, input, show, click } = menuFixture(events)
  await bindings.put(input.conversation, task)
  const card = await show('running')
  events.push(assistant, { ...end, data: { turn: 3, reason: { kind } } })
  agent.status = 'idle'
  agent.session.seq = end.seq + 1
  expect(await click(card.id, 'stop')).toContain(feedback)
  expect(cancellations).toHaveLength(0)
  expect(await show('ended')).toMatchObject({
    title,
    buttons: [{ key: 'result' }, { key: 'new' }],
  })
})

test('发新卡后仍可提示旧卡过期，满半小时忽略点击，过期的新建会话按钮不能重置绑定', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { agent, api, bindings, input, show, click, finish } = menuFixture([
      start,
      user,
      assistant,
      end,
    ])
    agent.status = 'idle'
    await bindings.put(input.conversation, task)
    const expired = await show('expired')
    const forgotten = await show('forgotten')
    const initial = Date.now()
    vi.setSystemTime(initial + 24 * 60_000)
    const fresh = await show('fresh')
    const history = vi.spyOn(api, 'events')
    finish.mockClear()
    expect(await click(expired.id, 'new')).toContain('卡片已过期')
    expect(history).not.toHaveBeenCalled()
    expect(bindings.get(input.conversation)).toEqual(task)
    expect(await click(fresh.id, 'result')).toBe('answer')
    vi.setSystemTime(initial + 30 * 60_000)
    finish.mockClear()
    await click(forgotten.id, 'result')
    expect(finish).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

test('按钮查询历史期间断线或超时，不再执行停止操作', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    for (const interrupted of ['disconnect', 'timeout']) {
      const { bindings, cancellations, api, input, show, click, finish } = menuFixture([
        start,
        user,
      ])
      const connection = new AbortController()
      await bindings.put(input.conversation, task)
      const card = await show('menu')
      const pending = Promise.withResolvers<void>()
      const read = api.events
      const events = vi.spyOn(api, 'events').mockImplementationOnce(async (...args) => {
        await pending.promise
        return read(...args)
      })
      finish.mockClear()
      const job = click(card.id, 'stop', connection.signal)
      await vi.advanceTimersByTimeAsync(1)
      expect(events).toHaveBeenCalledOnce()
      if (interrupted === 'disconnect') connection.abort()
      else await vi.advanceTimersByTimeAsync(4_000)
      await job
      pending.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(cancellations).toHaveLength(0)
      expect(finish.mock.calls.map(([text]) => text.includes('超时'))).toEqual(
        interrupted === 'disconnect' ? [] : [true],
      )
    }
  } finally {
    vi.useRealTimers()
  }
})

test('冷会话从分页历史恢复结果，排除推理块、其他来源与未完成的输出', async () => {
  const context = {
    ...user,
    seq: 8,
    data: { source: { kind: 'runtime-context', form: 'snapshot' } },
  }
  const { tasks } = fixture([start, user, context, { ...assistant, seq: 9 }, { ...end, seq: 10 }])
  expect(await tasks.control('key', '/result')).toBe('answer')
  const foreign = { ...user, data: { source: { kind: 'user', rpcId: 'desktop' } } }
  for (const events of [
    [start, foreign, assistant, end],
    [start, assistant, end],
    [start, user, assistant],
  ]) {
    const result = await fixture(events).tasks.control('key', '/result')
    expect(result).not.toMatch(/answer|private/)
  }
})

test.each(['agent-message', 'session-reference', 'unknown'])(
  '历史中混入 %s 后禁止停止、取回结果或继续追问',
  async kind => {
    const events = [start, user, { ...user, seq: 8, data: { source: { kind } } }]
    const { tasks, agent, api, cancellations } = fixture(events)
    expect(await tasks.control('key', '/stop')).toContain('无法确认任务归属')
    expect(cancellations).toHaveLength(0)
    events.push({ ...assistant, seq: 9 }, { ...end, seq: 10 })
    agent.status = 'idle'
    agent.session.seq = 11
    const prompt = vi.spyOn(api, 'prompt')
    expect(await tasks.control('key', '/result')).toContain('无法确认任务归属')
    expect(await tasks.run(incoming('next'), () => {})).toContain('/new')
    expect(prompt).not.toHaveBeenCalled()
  },
)

test('取消操作要求请求归属、活动轮次和最新游标同时匹配', async () => {
  const { tasks, agent, cancellations } = fixture([start, user])
  await tasks.control('other', '/stop')
  agent.session.seq++
  await tasks.control('key', '/stop')
  expect(cancellations).toHaveLength(0)
  agent.session.seq--
  await tasks.control('key', '/stop')
  expect(cancellations).toStrictEqual(['session'])
  const finished = fixture([start, user, assistant, end])
  await finished.tasks.control('key', '/stop')
  expect(finished.cancellations).toHaveLength(0)
})

test.each<Record<string, string>>([
  { kind: 'user', rpcId: 'desktop' },
  { kind: 'agent-message', form: 'relay', senderSessionId: 'other' },
])('只展示当前请求的文本增量，收件队列插入外部 $kind 后停止转发', source => {
  const turn = new Turn(task)
  turn.accept(start)
  turn.accept(user)
  type StreamStart = Extract<SessionAssistantStreamFrame, { type: 'start' }>
  const attempt = 'a' as StreamStart['attemptId']
  turn.delta({
    type: 'start',
    turn: 3,
    attemptId: attempt,
    revision: 1,
    step: 0,
    startedAfterSeq: user.seq as StreamStart['startedAfterSeq'],
  })
  let index = 0
  const delta = (type: string, attemptId = attempt) =>
    turn.delta({
      type: 'chunk',
      attemptId,
      revision: 1,
      time: 0,
      index: attemptId === attempt ? index++ : 0,
      chunk: { type, text: 'x' },
    })
  expect(delta('reasoning-delta')).toBeUndefined()
  expect(delta('text-delta', 'other' as StreamStart['attemptId'])).toBeUndefined()
  expect(delta('text-delta')).toBe('x')
  turn.accept({
    time: 0,
    seq: 8,
    type: 'agent/inbox/spliced',
    data: { inserted: [{ source }] },
  })
  expect(delta('text-delta')).toBeUndefined()
  expect(turn.foreign).toBe(true)
  expect(turn.owned).toBe(false)
})

test('明确拒绝时恢复上一条记录，受理回执丢失时按请求记录核对且不重发', async () => {
  const events = [start, user, assistant, end]
  const { tasks, agent, api, bindings } = fixture(events)
  agent.status = 'idle'
  const input = incoming('next')
  let attempts = 0
  api.prompt = async () => {
    attempts++
    throw new RemoteError('session/agent-busy', 'rejected', { reason: 'busy' })
  }
  expect(await tasks.run(input, () => {})).toContain('未受理')
  expect(bindings.get('key')).toEqual(task)
  expect(await tasks.control('key', '/result')).toBe('answer')
  api.prompt = async ({ requestId }) => {
    attempts++
    events.push(
      { ...start, seq: 10 },
      { ...user, seq: 11, data: { source: { kind: 'user', rpcId: requestId } } },
      { ...assistant, seq: 12 },
      { ...end, seq: 13 },
    )
    throw new Error('ack lost')
  }
  expect(await tasks.run(incoming('retry'), () => {})).toBe('answer')
  expect(attempts).toBe(2)
  expect(bindings.get('key')).toEqual({ ...task, requestId: 'retry', afterSeq: 9 })
})

test('受理未知时保留待核实记录，禁止自动重试或误报上一条结果', async () => {
  const { tasks, api, bindings, agent } = fixture([start, user, assistant, end])
  agent.status = 'idle'
  let attempts = 0
  api.prompt = async () => {
    attempts++
    throw new Error('unknown')
  }
  const input = incoming('uncertain')
  expect(await tasks.run(input, () => {})).toContain('无法确认任务')
  expect(bindings.get('key')).toMatchObject({ pending: true, previous: task })
  expect(await tasks.control('key', '/result')).toContain('无法确认任务')
  expect(await tasks.run({ ...input, messageId: 'another' }, () => {})).toContain('无法确认任务')
  expect(attempts).toBe(1)
})

test('分页期间归档或切换绑定，禁止返回旧任务结果', async () => {
  for (const action of ['archive', 'replace']) {
    const { api, archivedSessionIds, tasks, bindings } = fixture([start, user, assistant, end])
    const read = api.events.bind(api)
    api.events = async (request, signal) => {
      const page = await read(request, signal)
      if (request.beforeSeq !== undefined) {
        if (action === 'archive') archivedSessionIds.push(task.sessionId)
        else await bindings.put('key', { ...task, requestId: 'another' })
      }
      return page
    }
    expect(await tasks.control('key', '/result')).toContain('无法确认')
  }
})

test.each([
  {
    scenario: '拼接快照和后续增量',
    preset: config.agentPreset,
    turn: 3,
    expected: ['ans', 'answer'],
  },
  { scenario: '忽略其他轮次', preset: config.agentPreset, turn: 2, expected: [] },
  { scenario: '自定义预设不转发草稿', preset: 'custom', turn: 3, expected: [] },
])('订阅已开始的生成时$scenario，最终结果以持久化消息为准', async ({ preset, turn, expected }) => {
  const history = [start, user, assistant, end]
  const { tasks, agent, api } = fixture(history, preset)
  agent.status = 'idle'
  const next = { ...user, seq: 11, data: { source: { kind: 'user', rpcId: 'next' } } }
  type StreamStart = Extract<SessionAssistantStreamFrame, { type: 'start' }>
  const attemptId = 'a' as StreamStart['attemptId']
  api.prompt = async () => ({ accepted: true })
  api.follow = async function* ({ assistantStream }) {
    expect(assistantStream).toBe(preset === config.agentPreset ? true : undefined)
    yield {
      ...snapshot([{ ...start, seq: 10 }, next], preset),
      assistantStream: {
        revision: 3,
        activeAttempt: {
          attemptId,
          turn,
          step: 1,
          startedAfterSeq: 11 as StreamStart['startedAfterSeq'],
          nextIndex: 2,
          stream: [
            { type: 'reasoning-chunks', index: 0, time0: 1, dt: [], texts: ['private'] },
            { type: 'text-chunks', index: 1, time0: 2, dt: [], texts: ['ans'] },
          ],
        },
      },
    }
    yield {
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId,
        revision: 4,
        time: 3,
        index: 2,
        chunk: { type: 'text-delta', index: 1, text: 'wer' },
      },
    }
    yield {
      type: 'event',
      event: {
        ...assistant,
        seq: 12,
        data: { turn: 3, message: { content: [{ type: 'text', text: 'final' }] } },
      },
    }
    yield { type: 'event', event: { ...end, seq: 13 } }
  }
  const progress: string[] = []
  expect(await tasks.run(incoming('next'), t => progress.push(t))).toBe('final')
  expect(progress).toEqual(expected)
})

test('快照和实时审批重叠时，最后一项审批结束才恢复处理提示', async () => {
  const { tasks, api, agent } = fixture([start, user, assistant, end], 'custom')
  agent.status = 'idle'
  api.prompt = async () => ({ accepted: true })
  api.follow = async function* () {
    yield snapshot(
      [
        { ...start, seq: 10 },
        { ...user, seq: 11, data: { source: { kind: 'user', rpcId: 'next' } } },
        { ...user, seq: 12, type: 'approval/asked', data: { id: 'a' } },
      ],
      'custom',
    )
    const approval = (seq: number, type: string, id?: string): SessionEventEntry => ({
      type: 'event',
      event: { time: 0, seq, type, data: id ? { id } : {} },
    })
    yield approval(13, 'approval/asked', 'b')
    yield approval(14, 'approval/decided', 'a')
    yield approval(15, 'approval/decided', 'a')
    yield { type: 'event', event: { ...user, seq: 16, type: 'tool/call' } }
    yield approval(17, 'approval/asked')
    yield approval(18, 'approval/decided', 'b')
    expect(progress).toEqual(['等待在 DSH 中确认。'])
    yield approval(19, 'approval/decided')
    yield { type: 'event', event: { ...assistant, seq: 20 } }
    yield { type: 'event', event: { ...end, seq: 21 } }
  }
  const progress: string[] = []
  expect(await tasks.run(incoming('next'), value => progress.push(value))).toBe('answer')
  expect(progress).toEqual(['等待在 DSH 中确认。', '正在处理…'])
})

test('已受理任务在跟踪返回时到期，提示查询结果而非权限异常', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { tasks, api, agent } = fixture([start, user, assistant, end])
    agent.status = 'idle'
    api.prompt = async () => ({ accepted: true })
    const deadline = Date.now() + 1000
    vi.spyOn(tasks.gateway, 'follow').mockImplementationOnce(async () => {
      vi.setSystemTime(deadline)
      return undefined
    })
    expect(await tasks.run(incoming('next'), () => {}, deadline)).toContain('任务仍可在 DSH 中查看')
  } finally {
    vi.useRealTimers()
  }
})

test('慢查询超过截止时间即释放等待，迟到的历史结果不能触发停止', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const { tasks, api, cancellations } = fixture([start, user])
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<AbortSignal>()
    const read = api.events.bind(api)
    api.events = async (q, signal) => {
      entered.resolve(signal)
      await gate.promise
      return read(q, signal)
    }
    const job = tasks.control('key', '/stop', Date.now() + 10)
    const signal = await entered.promise
    await vi.advanceTimersByTimeAsync(11)
    expect(signal.aborted).toBe(true)
    expect(await job).toContain('超时')
    gate.resolve()
    await Promise.resolve()
    expect(cancellations).toEqual([])

    // The event loop can resume a promise after the deadline but before it runs timers.
    api.events = async (q, signal) => {
      const page = await read(q, signal)
      vi.setSystemTime(Date.now() + 11)
      return page
    }
    expect(await tasks.control('key', '/stop', Date.now() + 10)).toContain('超时')
    expect(cancellations).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

test('提交回执超时保留待核实绑定，重投不重发，后续仍可按历史取回结果', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const events = [start, user, assistant, end]
    const { tasks, api, agent, bindings } = fixture(events)
    agent.status = 'idle'
    const ack = Promise.withResolvers<void>()
    const started = Promise.withResolvers<AbortSignal>()
    api.prompt = async (_, signal) => {
      started.resolve(signal)
      await ack.promise
      return { accepted: true }
    }
    const input = incoming('pending')
    const job = tasks.run(input, () => {}, Date.now() + 20)
    const signal = await started.promise
    expect(tasks.rows.get('pending')).toMatchObject({ state: 'submitting' })
    await vi.advanceTimersByTimeAsync(21)
    expect(await job).toContain('无法确认')
    expect(signal.aborted).toBe(true)
    expect(tasks.rows.get('pending')).toMatchObject({ state: 'uncertain' })
    expect(bindings.get('key')).toMatchObject({
      pending: true,
      requestId: 'pending',
      previous: task,
    })
    expect(await new ReceiptStore(tasks.rows).claim(input, false)).toBeUndefined()
    ack.resolve()
    events.push(
      { ...start, seq: 10 },
      { ...user, seq: 11, data: { source: { kind: 'user', rpcId: 'pending' } } },
      { ...assistant, seq: 12 },
      { ...end, seq: 13 },
    )
    expect(await tasks.control('key', '/result')).toBe('answer')
  } finally {
    vi.useRealTimers()
  }
})

test('暂存绑定写入超时后禁止新写入，迟到的绑定回滚到原请求', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const gate = Promise.withResolvers<void>()
  try {
    const { tasks, agent, api, bindings } = fixture([start, user, assistant, end])
    agent.status = 'idle'
    const prompt = vi.spyOn(api, 'prompt')
    const put = bindings.put
    vi.spyOn(bindings, 'put').mockImplementationOnce(async (key, row) => {
      await gate.promise
      await put(key, row)
    })
    const job = tasks.run(incoming('delayed'), () => {}, Date.now() + 20)
    await vi.advanceTimersByTimeAsync(21)
    expect(await job).toContain('未提交')
    expect(await tasks.control('key', '/new')).toContain('仍在保存')
    expect(await tasks.run(incoming('second'), () => {})).toContain('仍在保存')
    gate.resolve()
    await vi.advanceTimersByTimeAsync(1)
    expect(bindings.get('key')).toEqual(task)
    expect(tasks.rows.get('delayed')).toMatchObject({ state: 'not-submitted', reason: 'expired' })
    expect(prompt).not.toHaveBeenCalled()
    expect(await tasks.control('key', '/new')).toContain('已切换')
  } finally {
    gate.resolve()
    vi.useRealTimers()
  }
})

function submissionContext() {
  const { ctx } = taskContext()
  const prompt = vi.fn<SessionApi['prompt']>().mockResolvedValue({ accepted: true })
  const agent = { session: { seq: 6 }, model: { select() {} } }
  ctx.provide('agents', new Map([[sessionId, agent]]))
  ctx.provide('sessionController', {
    resolveAgent: async () => ({ agent }),
    create: async () => ({ sessionId, agentPreset: config.agentPreset }),
    state: async () => state(5, false),
    prompt,
  })
  return { ctx, prompt }
}

test.each(['queued', 'submitting', 'bindings'])(
  '卸载时等待 %s 写入及补偿完成，关闭存储后重投可重新受理',
  async phase => {
    const { ctx, prompt } = submissionContext()
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const tables: Record<string, Record<string, Binding | ReceiptRow>> = {
      bindings: {},
      receipts: {},
    }
    // Use the real domain queue: close rejects new writes even while draining a put.
    const unit = {
      loadAll: async () => ({ tables: structuredClone(tables), global: null }),
      async putRecord(table: string, key: string, value: Binding | ReceiptRow) {
        if (typeof value !== 'number' && ('state' in value ? value.state : table) === phase) {
          started.resolve()
          await gate.promise
        }
        tables[table][key] = value
      },
      async deleteRecord(table: string, key: string) {
        delete tables[table][key]
      },
      close: async () => {},
    }
    ctx.provide('storage', { backend: { get: () => ({ kv: { open: async () => unit } }) } })
    ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'test' }))
    const storage = await openStorage(ctx)
    const controller = new AbortController()
    const service = new TaskService(new DshSessionGateway(ctx, config), storage.bindings)
    const router = new Router(
      config,
      storage.receipts,
      service,
      createCommandRegistry(),
      controller.signal,
    )
    const message = {
      botId: 'bot',
      chatType: 'single',
      userId: 'a',
      messageId: '1',
      text: 'test',
    } as const
    const input = authorize(config, message)
    assert.isDefined(input)
    const finish = vi.fn<Reply['finish']>()
    const job = router.receive(message, { progress() {}, finish })
    await started.promise
    controller.abort()
    const closing = router.drain().then(storage.close)
    await setImmediate()
    gate.resolve()
    await Promise.all([job, closing])
    expect(prompt).not.toHaveBeenCalled()
    expect(finish).not.toHaveBeenCalled()
    expect(tables.bindings).toEqual({})
    expect(tables.receipts[input.messageId]).toMatchObject({
      state: 'not-submitted',
      reason: 'shutdown',
    })
    const reopened = await openStorage(ctx)
    try {
      expect(await reopened.receipts.claim(input, false)).toBeDefined()
    } finally {
      await reopened.close()
    }
  },
)

test.each(['submitting', 'accepted'])(
  '回执写入 %s 卡住时释放名额，迟到写入不会重复提交',
  async phase => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const gate = Promise.withResolvers<void>()
    try {
      const { ctx, prompt } = submissionContext()
      const { service, rows } = makeTasks(ctx, memoryTable<Binding>())
      const put = rows.put
      const blocked = vi.spyOn(rows, 'put').mockImplementation(async (id, row) => {
        if (typeof row !== 'number' && row.state === phase) await gate.promise
        await put(id, row)
      })
      const router = new Router(
        config,
        new ReceiptStore(rows),
        service,
        createCommandRegistry(),
        new AbortController().signal,
      )
      const replies: string[] = []
      const job = router.receive(
        { botId: 'bot', messageId: '1', chatType: 'single', userId: 'a', text: 'test' },
        {
          progress() {},
          finish: async text => {
            replies.push(text)
          },
        },
      )
      await vi.advanceTimersByTimeAsync(workWindowMs + 1)
      expect(blocked).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ state: phase }),
      )
      expect(router.counts.running).toBe(0)
      await job
      expect(replies[0]).toContain(phase === 'accepted' ? '/result' : '未提交')
      gate.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect([...rows.entries()][0][1]).toMatchObject(
        phase === 'accepted'
          ? { state: 'accepted' }
          : { state: 'not-submitted', reason: 'expired' },
      )
      expect(prompt).toHaveBeenCalledTimes(phase === 'accepted' ? 1 : 0)
      expect(replies).toHaveLength(1)
    } finally {
      gate.resolve()
      vi.useRealTimers()
    }
  },
)

test('普通消息使用到达时间计算剩余预算，创建卡住时释放名额，迟到的会话不会提交', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const created = Promise.withResolvers<SessionCreateValue>()
  try {
    const { ctx } = taskContext()
    const read = vi.fn<SessionApi['state']>().mockResolvedValue(state(5, false))
    const prompt = vi.fn<SessionApi['prompt']>()
    ctx.provide('sessionController', { create: () => created.promise, state: read, prompt })
    const { service, rows } = makeTasks(ctx, memoryTable<Binding>())
    const router = new Router(
      config,
      new ReceiptStore(rows),
      service,
      createCommandRegistry(),
      new AbortController().signal,
    )
    const replies: string[] = []
    const job = router.receive(
      { botId: 'bot', messageId: '1', chatType: 'single', userId: 'a', text: 'first' },
      {
        progress() {},
        finish: async text => {
          replies.push(text)
        },
      },
      Date.now() - workWindowMs + 20,
    )
    await vi.advanceTimersByTimeAsync(10)
    expect(router.counts.running).toBe(1)
    await vi.advanceTimersByTimeAsync(11)
    expect(router.counts.running).toBe(0)
    await job
    expect(replies[0]).toContain('未提交')
    expect([...rows.entries()][0][1]).toMatchObject({ state: 'not-submitted', reason: 'expired' })
    created.resolve({ sessionId, agentPreset: config.agentPreset })
    await vi.advanceTimersByTimeAsync(1)
    expect(read).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
  } finally {
    created.resolve({ sessionId, agentPreset: config.agentPreset })
    vi.useRealTimers()
  }
})
