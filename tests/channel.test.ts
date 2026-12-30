import { assert, expect, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.ts'
import { RequestContext } from '../src/contracts/request.ts'
import type { CommandHandler } from '../src/index.ts'
import { createCommandRegistry } from '../src/channel/commands.ts'

test('命令只交给对应处理者，旧注销函数无法移除新注册', async () => {
  const commands = createCommandRegistry()
  const replies: string[] = []
  const input = { messageId: 'test', conversation: 'key', userId: 'tester', text: '/日报 今天' }
  using request = new RequestContext(input.messageId, new AbortController().signal)
  const handler: CommandHandler = event => event.reply(event.args)
  const remove = commands.register('/日报', handler)
  expect(() => commands.register('/日报', handler)).toThrow(/Duplicate/)
  expect(() => commands.register('/stop', handler)).toThrow(/Reserved/)
  const previous = commands.resolve('/日报')
  assert.isDefined(previous)
  remove()
  expect(commands.resolve('/日报')).toBeUndefined()
  commands.register('/日报', handler)
  remove()
  const dispatch = commands.resolve('/日报')
  assert.isDefined(dispatch)
  const reply = {
    progress() {},
    finish: async (text: string) => {
      replies.push(text)
    },
  }
  await previous(input, reply, request)
  await dispatch(input, reply, request)
  expect(replies).toStrictEqual(['今天'])
})

test('Cordis 加载和卸载服务，业务插件通过 effect 清理命令', async () => {
  const ctx = new Context()
  const provider = ctx.plugin(plugin)
  await provider.await()
  const service = ctx.get('wecomChannel')
  assert.isDefined(service)
  const { commands } = service
  expect(Object.keys(commands)).toEqual(['register'])
  const consumer = ctx.plugin({
    name: 'example-consumer',
    inject: ['wecomChannel'],
    apply(context) {
      context.effect(() => context.wecomChannel.commands.register('/日报', () => {}))
    },
  })
  await consumer.await()
  expect(() => commands.register('/日报', () => {})).toThrow(/Duplicate/)
  await consumer.dispose()
  const remove = commands.register('/日报', () => {})
  remove()
  await provider.dispose()
  expect(ctx.get('wecomChannel')).toBeUndefined()
})
