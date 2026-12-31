import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-settings-controller/remote'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { defaultSecretRef, packageName, type ChannelConfig } from '../shared.ts'
import { statusRemote } from '../status.ts'
import { Settings, type SettingsInjected } from './Settings.tsx'
import { en, zh } from './locales.ts'

export const inject = [
  'slots',
  'locale',
  'configForms',
  'workspaces',
  'remote',
  'remote:credentials',
  'remote:models',
]

export async function apply(ctx: Context) {
  await ctx.remote.$mount(statusRemote)
  ctx.inject(['remote:wecomChannelStatus', ...inject], registerSettings)
}

function registerSettings(ctx: Context) {
  const locale = 'wecomChannel'
  ctx.effect(() => ctx.locale.register(locale, { zh, en }))
  const form = ctx.configForms.get<ChannelConfig>('wecom-channel')
  const credentials = ctx.remote.credentials
  function writableConfig(revision: number | undefined) {
    const snapshot = form.getSnapshot()
    if (snapshot.status === 'ready' && snapshot.writable && snapshot.revision === revision)
      return snapshot.value
  }
  const face: SettingsInjected = {
    hooks: { settings: form, workspaces: ctx.workspaces.list },
    async pair(request, revision) {
      if (request.action !== 'cancel' && !writableConfig(revision)) return { state: 'denied' }
      const result = await ctx.remote.wecomChannelStatus.pair(request)
      if (!result.ok) return { state: 'unavailable' }
      return request.action === 'cancel' || writableConfig(revision)
        ? result.value
        : { state: 'denied' }
    },
    async catalog() {
      const result = await ctx.remote.models.catalog()
      return result.ok ? result.value : undefined
    },
    async status() {
      const result = await ctx.remote.wecomChannelStatus.snapshot()
      return result.ok ? result.value : undefined
    },
    async describe(ref) {
      const result = await credentials.describe([ref])
      return result.ok ? result.value[ref] : undefined
    },
    async writeSecret(value, revision) {
      const current = writableConfig(revision)
      if (!current || current.enabled || current.secretRef !== defaultSecretRef) return false
      return (await credentials.set(defaultSecretRef, value)).ok
    },
    async save(values, revision) {
      if (!writableConfig(revision)) return false
      return form.mutate(
        Object.entries(values).map(([key, value]) => ({ op: 'set', path: [key], value })),
        revision,
      )
    },
  }

  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register(
      {
        name: 'plugins.bundle.config',
        key: packageName,
        locale,
        inject: () => face,
      },
      Settings,
    ),
  )
}
