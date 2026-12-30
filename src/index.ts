import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { CommandRegistrar } from './contracts/channel.ts'
import { createCommandRegistry } from './channel/commands.ts'
import { Config, type Fields } from './runtime/config.ts'
import { createRuntime } from './runtime/lifecycle.ts'
import { packageName } from './shared.ts'
import {
  statusService,
  statusRemote,
  type ChannelStatus,
  type ConnectionState,
  type PairRequest,
  type PairResult,
} from './status.ts'

export type { CommandEvent, CommandHandler } from './contracts/channel.ts'
export type { ConnectionState, ChannelStatus } from './status.ts'
export { Config }

export interface WecomChannel {
  readonly commands: CommandRegistrar
  readonly status: ConnectionState
  snapshot(): Promise<ChannelStatus>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    wecomChannel: WecomChannel
    wecomChannelStatus: StatusService
  }
}

class StatusService extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly runtime: ReturnType<typeof createRuntime>,
  ) {
    super(ctx, statusService)
  }
  @Remote
  snapshot() {
    return this.runtime.snapshot()
  }
  @Remote
  async pair(request: PairRequest): Promise<PairResult> {
    const peer = this.ctx.invocation?.peer
    if (!peer || peer.principal.kind !== 'owner' || peer.signal.aborted) return { state: 'denied' }
    return this.runtime.pair(request, peer)
  }
}

export const name = packageName

export function apply(ctx: Context, fields: Fields) {
  const commands = createCommandRegistry()
  const runtime = createRuntime(ctx, fields, commands)
  ctx.provide('wecomChannel', {
    commands: { register: commands.register },
    get status() {
      return runtime.status
    },
    snapshot: runtime.snapshot,
  } satisfies WecomChannel)
  ctx.inject(['typert'], host => {
    host.typert.register({
      package: packageName,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: statusRemote.descriptors,
    })
    new StatusService(host, runtime)
  })
}
