export interface CommandEvent {
  readonly userId: string
  readonly args: string
  reply(text: string): Promise<void>
}

export type CommandHandler = (event: CommandEvent) => void | Promise<void>

const reserved = new Set(['/help', '/new', '/status', '/result', '/stop'])

export function createCommandRegistry() {
  const commands = new Map<string, CommandHandler>()

  function register(command: string, handler: CommandHandler): () => void {
    if (!/^\/[^\s/]+$/u.test(command)) throw new Error(`Invalid command: ${command}`)
    if (reserved.has(command)) throw new Error(`Reserved command: ${command}`)
    if (commands.has(command)) throw new Error(`Duplicate command: ${command}`)

    commands.set(command, handler)
    let active = true
    return () => {
      if (!active) return
      active = false
      commands.delete(command)
    }
  }

  // Only the inbound router should dispatch, after verifying the sender.
  async function dispatch(command: string, event: CommandEvent): Promise<boolean> {
    const handler = commands.get(command)
    if (!handler) return false
    await handler(event)
    return true
  }

  return { register, dispatch }
}
