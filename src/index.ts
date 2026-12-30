import type { Context } from '@deepseek-ai/cordis'
import type { CommandRegistrar } from './contracts/channel.ts'
import { createCommandRegistry } from './channel/commands.ts'

export type { CommandEvent, CommandHandler } from './contracts/channel.ts'

export interface WecomChannel {
  readonly commands: CommandRegistrar
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    wecomChannel: WecomChannel
  }
}

export const name = 'dsh-wecom-channel'

export function apply(ctx: Context) {
  const { register } = createCommandRegistry()
  ctx.provide('wecomChannel', { commands: { register } } satisfies WecomChannel)
}
