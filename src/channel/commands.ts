import type {
  CommandEvent,
  CommandHandler,
  CommandRegistrar,
  Incoming,
  Reply,
} from '../contracts/channel.ts'
import { RequestContext } from '../contracts/request.ts'

type Dispatch = (input: Incoming, reply: Reply, request: RequestContext) => Promise<void>

export interface CommandRegistry extends CommandRegistrar {
  resolve(name: string): Dispatch | undefined
  names(): string[]
}

const reserved = new Set(['/help', '/new', '/status', '/result', '/stop', '/bind'])
const commandTimeoutMs = 30_000

const shortcuts = new Map([
  ['菜单', '/help'],
  ['帮助', '/help'],
  ['新建会话', '/new'],
  ['开启新对话', '/new'],
  ['任务状态', '/status'],
  ['查看进度', '/status'],
  ['查看结果', '/result'],
  ['最近结果', '/result'],
  ['停止任务', '/stop'],
  ['取消任务', '/stop'],
])

export function commandOf(text: string) {
  return text.startsWith('/') ? text.split(/\s/u, 1)[0] : shortcuts.get(text.trim())
}

export function help(names: string[], compact = false) {
  if (compact)
    return '新建会话 /new\n查看进度 /status\n查看结果 /result\n停止任务 /stop\n发送 /help 查看全部指令。'
  return [
    '直接发消息即可提问或追问。发送「菜单」查看当前可用操作。',
    '新建会话 /new · 保留原对话记录',
    '查看进度 /status · 查询最近任务',
    '查看结果 /result · 获取完整回复',
    '停止任务 /stop · 仅停止当前任务',
    '帮助 /help · 查看指令',
    ...(names.length ? ['业务指令', ...names] : []),
  ].join('\n')
}

function executor(command: string, handler: CommandHandler, owner: AbortSignal): Dispatch {
  return async (input, reply, request) => {
    const parent = AbortSignal.any([request.signal, owner])
    const deadline = Math.min(request.deadline, Date.now() + commandTimeoutMs)
    using execution = new RequestContext(request.requestId, parent, request.receivedAt, deadline)
    reply.bindCommand?.(execution.signal)
    let answered = false
    const event: CommandEvent = {
      requestId: request.requestId,
      userId: input.userId,
      groupId: input.groupId,
      args: input.text.slice(command.length).trim(),
      signal: execution.signal,
      deadline,
      progress(text) {
        if (!answered && execution.active) reply.progress(text)
      },
      async reply(text) {
        if (answered || !execution.active || !text.trim()) return
        answered = true
        await reply.finish(text)
      },
    }
    try {
      await execution.wait(async () => handler(event))
    } catch {
      if (answered || owner.aborted || request.interruption === 'shutdown') return
      return reply.finish(
        execution.active
          ? '业务命令处理失败，请先在业务系统中核实执行结果，避免重复操作。'
          : '命令处理超时，请检查业务系统中的执行结果。',
      )
    }
    if (!answered && execution.active) return reply.finish('命令已处理。')
  }
}

export function createCommandRegistry(): CommandRegistry {
  const commands = new Map<string, Dispatch>()

  function register(command: string, handler: CommandHandler): () => void {
    if (!/^\/[^\s/]+$/u.test(command)) throw new Error(`Invalid command: ${command}`)
    if (reserved.has(command)) throw new Error(`Reserved command: ${command}`)
    if (commands.has(command)) throw new Error(`Duplicate command: ${command}`)

    const owner = new AbortController()
    commands.set(command, executor(command, handler, owner.signal))
    return () => {
      if (owner.signal.aborted) return
      commands.delete(command)
      owner.abort()
    }
  }

  // Only the inbound router can capture a dispatcher, after verifying the sender.
  return {
    register,
    resolve: (name: string) => commands.get(name),
    names: () => [...commands.keys()],
  }
}
