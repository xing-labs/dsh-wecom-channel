import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { assert, expect, test, vi } from 'vitest'
import manifest from '../package.json' with { type: 'json' }
import type * as Client from '../src/client/index.ts'
import type { SettingsInjected } from '../src/client/Settings.tsx'
import type { statusRemote } from '../src/status.ts'
import { config } from './fixtures.ts'

interface ClientRegistration {
  id: string
  factory(require: (id: string) => object): Pick<typeof Client, 'apply'>
  meta(): { stylesheets: Record<string, { text(): string }> }
}

async function loadClient() {
  const path = manifest.exports['./client'].default
  const { env } = import.meta as ImportMeta & { env: { MODE: string } }
  if (env.MODE === 'built') {
    return readFile(new URL('../' + path, import.meta.url), 'utf8')
  }

  // Watch and standalone Vitest runs must reflect the current source, even with a stale dist.
  const { build } = await import('tsdown')
  const { default: config } = await import('../tsdown.config.ts')
  const {
    bundles: [bundle],
  } = await build({ ...config, config: false, write: false, logLevel: 'silent' })
  const entry = bundle.chunks.find(chunk => chunk.type === 'chunk' && chunk.isEntry)
  assert(entry?.type === 'chunk')
  expect('./' + config.outDir + '/' + entry.fileName).toBe(path)
  return entry.code
}

test('DSH 能加载客户端产物，复用宿主组件并注册设置页和样式', async () => {
  const registrations: ClientRegistration[] = []
  const window = {
    __ModuleLoader__: { load: (value: ClientRegistration) => registrations.push(value) },
  }
  runInNewContext(await loadClient(), { window })
  expect(registrations).toHaveLength(1)
  const [client] = registrations
  expect(client.id).toBe(manifest.name)
  const modules = new Set<string>()
  const plugin = client.factory(id => {
    modules.add(id)
    return {}
  })
  expect(modules).toEqual(
    new Set(['@deepseek-ai/dsh-client-ui-primitives/client', 'react', 'react/jsx-runtime']),
  )
  expect(client.meta().stylesheets['src/client/Settings.module.css'].text()).toContain('--dsw-')

  const ctx = new Context()
  const register = vi.fn<(slot: { inject(): SettingsInjected }, component: unknown) => void>()
  const set = vi.fn<() => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true })
  const mutate = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const pair = vi
    .fn<() => Promise<{ ok: true; value: { state: string } } | { ok: false }>>()
    .mockResolvedValue({ ok: true, value: { state: 'cancelled' } })
  const state = {
    status: 'ready',
    value: { ...config, enabled: false },
    writable: true,
    revision: 7,
  }
  ctx.provide('locale', { register: () => () => {} })
  ctx.provide('remote', {
    wecomChannelStatus: { pair },
    credentials: { set },
    models: { catalog: async () => ({ ok: true, value: { groups: [] } }) },
    async $mount(remote: typeof statusRemote) {
      expect(remote.descriptors[0].method).toBe('snapshot')
      return async () => {}
    },
  })
  ctx.provide('remote:credentials', {})
  ctx.provide('configForms', { get: () => ({ getSnapshot: () => state, mutate }) })
  ctx.provide('workspaces', { list: {} })
  ctx.provide('slots', {
    inject: (_: string, setup: () => void) => setup(),
    register,
  })
  await plugin.apply(ctx)
  expect(register).not.toHaveBeenCalled()
  ctx.provide('remote:wecomChannelStatus', {})
  expect(register).not.toHaveBeenCalled()
  ctx.provide('remote:models', {})
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
  const [slot, component] = register.mock.calls[0]
  expect(slot).toMatchObject({ name: 'plugins.bundle.config', key: manifest.name })
  expect(component).toBeTypeOf('function')

  // A previously rendered save callback must check the live snapshot at each write.
  const form = slot.inject()
  expect(await form.catalog()).toEqual({ groups: [] })
  state.status = 'unavailable'
  expect(await form.writeSecret('test-only', 7)).toBe(false)
  state.status = 'ready'
  state.revision++
  const ticket = 'a'.repeat(32)
  expect(await form.pair({ action: 'member', ticket }, 7)).toEqual({ state: 'denied' })
  expect(pair).not.toHaveBeenCalled()
  expect(await form.writeSecret('test-only', 7)).toBe(false)
  expect(set).not.toHaveBeenCalled()
  expect(await form.writeSecret('test-only', 8)).toBe(true)
  const pending = form.pair({ action: 'poll', ticket }, 8)
  state.writable = false
  expect(await pending).toEqual({ state: 'denied' })
  expect(await form.pair({ action: 'cancel', ticket }, 8)).toEqual({ state: 'cancelled' })
  expect(pair).toHaveBeenCalledTimes(2)
  expect(await form.save(state.value, 8)).toBe(false)
  expect(mutate).not.toHaveBeenCalled()
  state.writable = true
  pair.mockResolvedValueOnce({ ok: false })
  expect(await form.pair({ action: 'member', ticket }, 8)).toEqual({ state: 'unavailable' })
})
