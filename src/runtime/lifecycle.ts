import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CommandRegistry } from '../channel/commands.ts'
import type { Receiver } from '../contracts/channel.ts'
import { Router } from '../channel/router.ts'
import { createTasks } from './tasks.ts'
import { openStorage } from '../storage/domain.ts'
import { connect, createClient } from '../wecom/connection.ts'
import { packageName, restrictedPreset } from '../shared.ts'
import type { ChannelStatus, ConnectionState, PairRequest } from '../status.ts'
import { readConfig, validate, type Fields, type Config } from './config.ts'
import { checkPreset, registerPreset } from './preset.ts'
import { Pairing, type PairOwner } from './pairing.ts'

type Issue = NonNullable<ChannelStatus['issue']>
const services = [
  'sessionController',
  'workspaceRegistry',
  'agents',
  'agentDefaultModel',
  'llm',
  'agentPresets',
  'credentials',
  'storageDomain',
]

interface Instance {
  host: Context
  config: Config
  router?: Router
}

function hasWorkspace({ host, config }: Instance) {
  if (!config.workspaceId) return null
  return host.workspaceRegistry.list().some(item => item.id === config.workspaceId)
}

export function createRuntime(ctx: Context, fields: Fields, commands: CommandRegistry) {
  const log = ctx.logger(packageName)
  let status: ConnectionState = 'disabled'
  let issue: ChannelStatus['issue'] = null
  let runtime: Fiber | undefined
  let current: Instance | undefined
  let changes = Promise.resolve()
  let revision = 0
  const pairing = new Pairing(ctx)
  ctx.effect(() => () => pairing.clear())

  function fail(reason: Issue) {
    status = 'error'
    issue = reason
    log.warn(`WeCom channel: ${reason} 检查失败，请检查通道设置。`)
  }

  async function mount(host: Context, config: Config, version: number) {
    const instance: Instance = { host, config }
    current = instance
    const signal = host.fiber.signal
    const live = () => !signal.aborted && version === revision
    function setStatus(state: ConnectionState) {
      if (!live()) return
      status = state
      if (state === 'conflict') issue = 'conflict'
      if (state === 'offline' || state === 'error') issue = 'connection'
      log.info(`WeCom channel: ${state}`)
    }

    // Cordis sibling effects unload concurrently. This one stack unwinds in reverse order.
    const resources = new AsyncDisposableStack()
    host.effect(() => async () => {
      if (current === instance) {
        pairing.clear()
        current = undefined
        status = 'waiting'
      }
      await resources.disposeAsync()
    })
    try {
      const secret = await host.credentials.resolve(credentialRef(config.secretRef))
      if (!live()) return
      if (!secret?.value) return fail('credentials')
      if (hasWorkspace(instance) === false) return fail('workspace')
      if (config.agentPreset === restrictedPreset) resources.defer(await registerPreset(host))
      if (!live()) return
      const available = await checkPreset(host, config.agentPreset)
      if (!live()) return
      if (!available) return fail('preset')

      const storage = await openStorage(host)
      resources.defer(storage.close)
      if (!live()) return
      const tasks = await createTasks(host, config, storage.bindings, () => {
        if (!live()) return
        issue = 'workspace'
        log.warn('WeCom channel: 自动工作区不可用，请检查工作区目录与权限。')
      })
      if (!live()) return
      const router = new Router(config, storage.receipts, tasks, commands, signal)
      instance.router = router
      const receiver: Receiver = {
        async receive(message, reply, receivedAt) {
          if (!live() || pairing.consume(message, config)) return
          await router.receive(message, reply, receivedAt)
        },
        async interact(event, respond, receivedAt, connection) {
          if (live()) await router.interact(event, respond, receivedAt, connection)
        },
      }
      resources.defer(() => router.drain())
      resources.defer(
        connect(createClient(config.botId, secret.value), receiver, setStatus, msg =>
          log.warn(msg),
        ),
      )
    } catch {
      if (live()) fail('startup')
      await resources.disposeAsync()
    }
  }

  function reload() {
    pairing.clear()
    const version = ++revision
    changes = changes
      .then(async () => {
        if (version !== revision) return
        await runtime?.dispose()
        runtime = undefined
        status = 'disabled'
        issue = null
        if (ctx.fiber.signal.aborted || version !== revision) return
        const config = readConfig(fields)
        if (!config.enabled) return
        validate(config)
        status = 'waiting'
        runtime = ctx.inject(services, host => mount(host, config, version))
      })
      .catch(() => fail('configuration'))
  }

  ctx.on('loader/volatile-update', reload)
  ctx.on('credentials/reference-updated', ref => {
    if (fields.secretRef.get() === ref) reload()
  })
  reload()

  return {
    async pair(request: PairRequest, owner: PairOwner) {
      const version = revision
      await changes
      if (version !== revision || ctx.fiber.signal.aborted || owner.signal.aborted)
        return { state: 'expired' } as const
      return pairing.handle(request, owner, readConfig(fields), status)
    },
    get status() {
      return status
    },
    snapshot: async (): Promise<ChannelStatus> => {
      const instance = current
      const preset = instance && (await checkPreset(instance.host, instance.config.agentPreset))
      const valid = instance && instance === current && !instance.host.fiber.signal.aborted
      return {
        connection: status,
        issue,
        workspace: valid ? hasWorkspace(instance) : null,
        preset:
          valid && issue !== 'credentials' && (issue !== 'workspace' || instance.router)
            ? Boolean(preset)
            : null,
        ...(current?.router?.counts ?? { running: 0, queued: 0 }),
      }
    },
  }
}
