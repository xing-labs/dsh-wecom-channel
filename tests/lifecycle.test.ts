import { mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { assert, expect, test, vi } from 'vitest'
import type { Reply, Receiver, TextMessage } from '../src/contracts/channel.ts'
import { validate } from '../src/runtime/config.ts'
import { Pairing } from '../src/runtime/pairing.ts'
import type { PairRequest } from '../src/status.ts'
import type { connect, createClient } from '../src/wecom/connection.ts'
import { defaultSecretRef } from '../src/shared.ts'
import { config, memoryDomain, provideModels } from './fixtures.ts'
import * as plugin from '../src/index.ts'

const connection = vi.hoisted(() => ({
  connect: vi.fn<typeof connect>(),
  createClient: vi.fn<typeof createClient>(),
}))
vi.mock('../src/wecom/connection.ts', () => connection)

test('预设故障时拒绝连接，连续重载只保留一个实例并按顺序释放资源', async () => {
  connection.connect.mockReset()
  const ctx = new Context()
  provideModels(ctx)
  const events: string[] = []
  const clients = new Set<Receiver>()
  let broken = true
  const message = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  connection.connect.mockImplementation((_, next, setState) => {
    events.push('connect')
    clients.add(next)
    setState('online')
    return () => {
      events.push('disconnect')
      clients.delete(next)
    }
  })
  ctx.provide('credentials', { resolve: async () => ({ value: 'temporary' }) })
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'work' }] })
  ctx.provide('agentPresets', {
    register: async () => async () => {
      events.push('unregister')
    },
    resolve: async (id: string) => ({ id, broken: broken ? 'not ready' : undefined }),
  })
  ctx.provide('storageDomain', {
    open: async () =>
      memoryDomain(async () => {
        events.push('close')
      }),
  })
  ctx.provide('sessionController', {})
  ctx.provide('agents', new Map())
  const provider = ctx.plugin(plugin, {
    enabled: true,
    botId: 'bot',
    allowedUsers: ['a'],
    workspaceId: 'work',
  })
  try {
    await provider.await()
    const service = ctx.get('wecomChannel')
    assert.isDefined(service)
    await vi.waitFor(() => expect(service.status).toBe('error'))
    expect(await service.snapshot()).toMatchObject({ issue: 'preset', preset: false })
    expect(connection.connect).not.toHaveBeenCalled()
    broken = false
    ctx.emit('loader/volatile-update', [])
    await vi.waitFor(() => expect(service.status).toBe('online'))
    expect(await service.snapshot()).toEqual({
      connection: 'online',
      workspace: true,
      preset: true,
      running: 0,
      queued: 0,
      issue: null,
    })
    const off = service.commands.register('/wait', async event => {
      event.signal.addEventListener('abort', () => events.push('abort'))
      started.resolve()
      await message.promise
      await event.reply('late')
    })
    const reply = {
      finish: vi.fn<Reply['finish']>().mockResolvedValue(undefined),
      progress: vi.fn<Reply['progress']>(),
    } satisfies Reply
    const [router] = clients
    assert.isDefined(router)
    expect(router).toHaveProperty('interact')
    expect(() => service.commands.register('/bind', async () => {})).toThrow(/Reserved/u)
    await router.receive(
      { messageId: 'code', botId: 'bot', chatType: 'single', userId: 'a', text: '/bind 123456' },
      reply,
    )
    expect(reply.finish).not.toHaveBeenCalled()
    const job = router.receive(
      {
        messageId: '1',
        botId: 'bot',
        chatType: 'single',
        userId: 'a',
        text: '/wait',
      },
      reply,
    )
    await started.promise
    events.length = 0
    ctx.emit('loader/volatile-update', [])
    ctx.emit('credentials/reference-updated', credentialRef(defaultSecretRef))
    ctx.emit('loader/volatile-update', [])
    await vi.waitFor(() => expect(connection.connect).toHaveBeenCalledTimes(2))
    expect(clients.size).toBe(1)
    expect(events).toEqual(['abort', 'disconnect', 'close', 'unregister', 'connect'])
    await job
    message.resolve()
    off()
    expect(reply.finish).not.toHaveBeenCalled()
  } finally {
    message.resolve()
    await provider.dispose()
  }
  expect(clients.size).toBe(0)
})

function pairingFixture() {
  const ctx = new Context()
  const resolve = vi
    .fn<() => Promise<{ value: string }>>()
    .mockResolvedValue({ value: 'temporary' })
  ctx.provide('credentials', { resolve })
  const disconnect = vi.fn<() => void>()
  connection.connect.mockReset().mockImplementation((_, __, status) => {
    status('online')
    return disconnect
  })
  const pairing = new Pairing(ctx)
  const peer = new AbortController()
  const owner = { id: 'owner', signal: peer.signal }
  const disabled = { ...config, enabled: false, allowedUsers: [] }
  const ticket = 'a'.repeat(32)
  const call = (action: PairRequest['action']) =>
    pairing.handle({ action, ticket }, owner, disabled, 'disabled')
  return { pairing, resolve, disconnect, peer, owner, ticket, call, disabled }
}

const single: TextMessage = {
  botId: 'bot',
  userId: 'new',
  messageId: '1',
  chatType: 'single',
  text: 'hello',
}

test('显示名和推理等级允许留空，拒绝首尾空白', () => {
  const fixed = { ...config, modelProvider: 'custom', modelId: 'selected' }
  expect(() => validate({ ...fixed, botName: '' })).not.toThrow()
  expect(() => validate({ ...fixed, botName: 'DSH 助手', reasoningEffort: 'high' })).not.toThrow()
  for (const space of [' high', 'high ', ' ']) {
    expect(() => validate({ ...fixed, reasoningEffort: space })).toThrow(/推理等级/u)
    expect(() => validate({ ...fixed, botName: space })).toThrow(/显示名/u)
  }
})

test('私聊讨论 /bind 正常分发，未配置显示名时群配对只认无前缀的命令', () => {
  const { pairing, ticket, owner } = pairingFixture()
  const settings = { ...config, botName: '' }
  const call = (action: PairRequest['action']) =>
    pairing.handle({ action, ticket }, owner, settings, 'online')
  try {
    for (const text of ['@alice 怎么使用 /bind 命令', '@Remote\nclass Example {}\n/bind 命令']) {
      expect(pairing.consume({ ...single, text }, settings)).toBe(false)
    }
    expect(pairing.consume({ ...single, text: '/bind invalid' }, settings)).toBe(true)
    const waiting = call('group')
    assert(waiting.state === 'waiting')
    const command = '/bind ' + waiting.code
    const group = { ...single, chatType: 'group', userId: 'a', groupId: 'new' } as const
    for (const prefix of ['@同事 ', '@助手 刚才的 ', '@助手\n这条消息 ']) {
      expect(pairing.consume({ ...group, text: prefix + command }, settings)).toBe(false)
    }
    expect(call('poll').state).toBe('waiting')
    expect(pairing.consume({ ...group, text: command }, settings)).toBe(true)
    expect(call('poll')).toMatchObject({ state: 'matched', groupId: 'new', prefixed: false })
  } finally {
    pairing.clear()
  }
})

test('首次配对只接收私聊验证码，识别后断开，仅允许原页面取回一次结果', async () => {
  const { pairing, call, owner, ticket, disabled, disconnect } = pairingFixture()
  try {
    expect(call('group').state).toBe('denied')
    expect(call('member').state).toBe('connecting')
    await Promise.resolve()
    const waiting = call('poll')
    assert(waiting.state === 'waiting')
    expect(waiting.code).toMatch(/^\d{6}$/u)
    expect(call('member').state).toBe('busy')
    const other = { ...owner, id: 'other' }
    expect(pairing.handle({ action: 'poll', ticket }, other, disabled, 'disabled')).toEqual({
      state: 'expired',
    })
    expect(
      pairing.handle({ action: 'cancel', ticket: 'b'.repeat(32) }, owner, disabled, 'disabled')
        .state,
    ).toBe('expired')
    const receiver = connection.connect.mock.calls[0][1]
    expect(receiver).not.toHaveProperty('interact')
    const reply = { progress: vi.fn<Reply['progress']>(), finish: vi.fn<Reply['finish']>() }
    const message = { ...single, text: '/bind ' + waiting.code }
    await receiver.receive(single, reply)
    const { text, ...sender } = message
    await receiver.receive({ ...sender, unsupported: true, leadingText: text }, reply)
    await receiver.receive({ ...message, chatType: 'group', groupId: 'eng' }, reply)
    await receiver.receive({ ...message, userId: 'user,extra' }, reply)
    await receiver.receive({ ...message, text: '/bind 000000' }, reply)
    expect(call('poll').state).toBe('waiting')
    await receiver.receive(message, reply)
    expect(disconnect).toHaveBeenCalledOnce()
    await receiver.receive({ ...message, userId: 'other' }, reply)
    expect(pairing.handle({ action: 'poll', ticket }, other, disabled, 'disabled')).toEqual({
      state: 'expired',
    })
    expect(call('poll')).toEqual({ state: 'matched', userId: 'new', prefixed: false })
    expect(call('poll')).toEqual({ state: 'expired' })
    expect(reply.finish).not.toHaveBeenCalled()
    expect(reply.progress).not.toHaveBeenCalled()
    expect(disabled.allowedUsers).toEqual([])
  } finally {
    pairing.clear()
  }
})

test('群配对复用在线连接，只有已保存的成员可以识别新群，支持回调去掉 @', () => {
  const { pairing, owner, ticket, resolve } = pairingFixture()
  const call = (action: PairRequest['action']) =>
    pairing.handle({ action, ticket }, owner, config, 'online')
  try {
    expect(pairing.handle({ action: 'group', ticket }, owner, config, 'offline').state).toBe(
      'offline',
    )
    for (const prefix of ['@助手  ', '']) {
      const waiting = call('group')
      assert(waiting.state === 'waiting')
      const command = '/bind ' + waiting.code
      const message: TextMessage = {
        ...single,
        userId: 'a',
        chatType: 'group',
        groupId: 'new',
        text: prefix + command,
      }
      expect(pairing.consume(single, config)).toBe(false)
      expect(pairing.consume({ ...single, text: '@助手 怎么使用 /bind 命令' }, config)).toBe(false)
      expect(pairing.consume({ ...message, text: '@助手 怎么使用 /bind 命令' }, config)).toBe(false)
      expect(pairing.consume({ ...message, text: '@其他 ' + command }, config)).toBe(false)
      for (const invalid of [
        { ...message, userId: 'other' },
        { ...message, botId: 'other' },
        { ...message, groupId: 'a b' },
        { ...single, text: command },
      ]) {
        expect(pairing.consume(invalid, config)).toBe(true)
      }
      expect(call('poll').state).toBe('waiting')
      expect(pairing.consume(message, config)).toBe(true)
      expect(call('poll')).toEqual({
        state: 'matched',
        userId: 'a',
        groupId: 'new',
        prefixed: Boolean(prefix),
      })
      expect(pairing.consume(message, config)).toBe(true)
      expect(call('poll').state).toBe('expired')
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(connection.connect).not.toHaveBeenCalled()
    expect(config.allowedGroups).toEqual(['team'])
  } finally {
    pairing.clear()
  }
})

test('取消、超时、错误码超限和页面断线均清理配对，迟到的凭据不能重新连接', async () => {
  const { pairing, call, peer, resolve, disconnect, disabled } = pairingFixture()
  vi.useFakeTimers()
  try {
    const late = Promise.withResolvers<{ value: string }>()
    resolve.mockReturnValueOnce(late.promise)
    call('member')
    expect(call('cancel').state).toBe('cancelled')
    late.resolve({ value: 'late' })
    await Promise.resolve()
    expect(connection.connect).not.toHaveBeenCalled()
    call('member')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(call('poll')).toEqual({ state: 'expired' })
    call('member')
    await Promise.resolve()
    for (let i = 0; i < 10; i++) pairing.consume({ ...single, text: '/bind 000000' }, disabled)
    expect(disconnect).toHaveBeenCalledTimes(2)
    expect(call('poll')).toEqual({ state: 'attempts' })
    call('member')
    await Promise.resolve()
    expect(call('cancel').state).toBe('cancelled')
    expect(disconnect).toHaveBeenCalledTimes(3)
    call('member')
    await Promise.resolve()
    peer.abort()
    expect(disconnect).toHaveBeenCalledTimes(4)
    expect(call('poll')).toEqual({ state: 'expired' })
  } finally {
    pairing.clear()
    vi.useRealTimers()
  }
})

test('没有工作区时默认允许启动且不建目录，指定不存在的工作区时拒绝连接', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'wecom-start-'))
  vi.stubEnv('DSH_HOME', home.path)
  const ctx = new Context()
  provideModels(ctx)
  connection.connect.mockReset().mockImplementation((_, __, setStatus) => {
    setStatus('online')
    return () => {}
  })
  ctx.provide('credentials', { resolve: async () => ({ value: 'temporary' }) })
  ctx.provide('workspaceRegistry', { list: () => [] })
  ctx.provide('agentPresets', { resolve: async (id: string) => ({ id }) })
  ctx.provide('storageDomain', { open: async () => memoryDomain() })
  ctx.provide('sessionController', {})
  ctx.provide('agents', new Map())
  const base = { enabled: true, botId: 'bot', allowedUsers: ['a'], agentPreset: 'fixture' }
  try {
    for (const missing of [false, true]) {
      const provider = ctx.plugin(plugin, missing ? { ...base, workspaceId: 'missing' } : base)
      try {
        await provider.await()
        const service = ctx.get('wecomChannel')
        assert.isDefined(service)
        await vi.waitFor(() => expect(service.status).toBe(missing ? 'error' : 'online'))
        expect(await service.snapshot()).toMatchObject({
          workspace: missing ? false : null,
          issue: missing ? 'workspace' : null,
        })
      } finally {
        await provider.dispose()
      }
    }
    expect(connection.connect).toHaveBeenCalledOnce()
    expect(await readdir(home.path)).toEqual([])
  } finally {
    vi.unstubAllEnvs()
  }
})
