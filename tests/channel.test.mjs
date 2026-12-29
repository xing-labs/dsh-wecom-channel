import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../dist/index.js'
import { createCommandRegistry } from '../dist/commands.js'

test('命令只交给对应处理者，旧注销函数无法移除新注册', async () => {
  const commands = createCommandRegistry()
  const replies = []
  const event = { userId: 'tester', args: '今天', reply: async text => { replies.push(text) } }
  const handler = ({ args, reply }) => reply(args)
  const remove = commands.register('/日报', handler)
  assert.throws(() => commands.register('/日报', handler), /Duplicate/)
  assert.throws(() => commands.register('/stop', handler), /Reserved/)
  remove()
  assert.equal(await commands.dispatch('/日报', event), false)
  commands.register('/日报', handler)
  remove()
  assert.equal(await commands.dispatch('/日报', event), true)
  assert.deepEqual(replies, ['今天'])
})

test('Cordis 加载和卸载服务，业务插件通过 effect 清理命令', async () => {
  const ctx = new Context()
  const provider = ctx.plugin(plugin)
  await provider.await()
  const commands = ctx.get('wecomChannel').commands
  assert.equal(commands.dispatch, undefined)
  const consumer = ctx.plugin({
    name: 'example-consumer',
    inject: ['wecomChannel'],
    apply(context) {
      context.effect(() => context.wecomChannel.commands.register('/日报', () => {}))
    },
  })
  await consumer.await()
  assert.throws(() => commands.register('/日报', () => {}), /Duplicate/)
  await consumer.dispose()
  const remove = commands.register('/日报', () => {})
  remove()
  await provider.dispose()
  assert.equal(ctx.get('wecomChannel'), undefined)
})
