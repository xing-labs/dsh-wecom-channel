import type { Context } from '@deepseek-ai/cordis'
import { createCommandRegistry } from './commands.js'

export type { CommandEvent, CommandHandler } from './commands.js'

export interface WecomChannel {
  readonly commands: Pick<ReturnType<typeof createCommandRegistry>, 'register'>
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
