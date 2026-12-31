import type { ChannelConfig } from '../shared.ts'
import type {
  ActionCard,
  Incoming,
  Interaction,
  Message,
  Receipt,
  Receipts,
  Receiver,
  Reply,
  TaskHandler,
} from '../contracts/channel.ts'
import { RequestContext } from '../contracts/request.ts'
import { authorize } from './authorization.ts'
import { Cards } from './cards.ts'
import { commandOf, help, type CommandRegistry } from './commands.ts'
import { ConversationQueue, limits } from './queue.ts'

const queueExpired = '等待时间过长，未提交任务，请重新发送。'
const drainTimeoutMs = 5_000
const longTaskMs = 10_000

export class Router implements Receiver {
  private readonly queue = new ConversationQueue()
  private readonly cards = new Cards()
  private readonly active = new Set<Promise<void>>()
  private readonly drainLimit = new AbortController()
  private readonly controls = { queries: 0, stops: 0 }

  constructor(
    private readonly config: ChannelConfig,
    private readonly receipts: Receipts,
    private readonly tasks: TaskHandler,
    private readonly commands: CommandRegistry,
    private readonly signal: AbortSignal,
  ) {}

  get counts() {
    const { running, queued } = this.queue.counts
    return { running: running + this.controls.queries + this.controls.stops, queued }
  }

  receive(message: Message, reply: Reply, receivedAt = Date.now()): Promise<void> {
    return this.handle(message, reply, receivedAt, this.signal)
  }

  interact(event: Interaction, respond: Reply['finish'], receivedAt: number, signal: AbortSignal) {
    return this.handle(
      event,
      { progress() {}, finish: respond },
      receivedAt,
      AbortSignal.any([this.signal, signal]),
    )
  }

  private handle(
    message: Message | Interaction,
    reply: Reply,
    receivedAt: number,
    signal: AbortSignal,
  ) {
    const input = authorize(this.config, message)
    if (!input || signal.aborted) return Promise.resolve()
    const event = 'kind' in message ? message : undefined
    const job =
      'unsupported' in message
        ? this.notifyOnce(
            input,
            reply,
            receivedAt,
            signal,
            '当前版本仅支持文本消息，请用文字描述问题或粘贴相关内容。',
          )
        : this.route(input, reply, receivedAt, signal, event).catch(async () => {
            if (!signal.aborted)
              await reply.finish('处理失败。请先发送「查看进度」核实任务状态，避免重复提交。')
          })
    this.active.add(job)
    return job.finally(() => this.active.delete(job))
  }

  private async notifyOnce(
    input: Incoming,
    reply: Reply,
    receivedAt: number,
    signal: AbortSignal,
    text: string,
    deadline?: number,
  ) {
    using request = new RequestContext(input.messageId, signal, receivedAt, deadline, signal)
    // Share one-shot deduplication with commands, without dispatching or queueing a task.
    if (!request.active) return
    const receipt = await request.settle(this.receipts.claim(input, true))
    if (receipt && request.active) await reply.finish(text)
  }

  async drain() {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        Promise.allSettled(this.active),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            if (this.signal.aborted) this.drainLimit.abort()
            resolve()
          }, drainTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private async route(
    input: Incoming,
    reply: Reply,
    receivedAt: number,
    signal: AbortSignal,
    event?: Interaction,
  ) {
    const { text, conversation } = input
    const click =
      event?.kind === 'click' ? this.cards.take(conversation, event.cardId, event.key) : undefined
    if (event?.kind === 'click' && !click) return
    // The click has its own response window. An expired card grants no command.
    if (click === 'expired')
      return this.notifyOnce(
        input,
        reply,
        receivedAt,
        signal,
        '卡片已过期，请发送「菜单」获取新卡。',
        receivedAt + 4000,
      )
    const menu = text.trim() === '菜单' && reply.attach !== undefined
    const command = event ? (click?.command ?? '/help') : menu ? '/status' : commandOf(text)
    // Reserve a second for replying to the original five-second event.
    const deadline = event ? Math.min(receivedAt + 4000, click?.expires ?? Infinity) : undefined
    // Only ordinary messages have follow-up writes. A command can stop waiting
    // on disconnect as soon as its one-shot claim has been started.
    using request = new RequestContext(
      input.messageId,
      signal,
      receivedAt,
      deadline,
      command ? signal : this.drainLimit.signal,
    )
    // Never transfer a command to a replacement registration during admission.
    const dispatch = command && !event ? this.commands.resolve(command) : undefined
    const claim = request.active ? this.receipts.claim(input, command !== undefined) : undefined
    const receipt = claim && (await request.settle(claim))
    const reason = request.interruption
    if (reason) {
      // A claim can finish after the deadline. Chain the skip to the actual write.
      if (!command && claim) await request.settle(claim.then(row => row?.skip(reason)))
      if (!signal.aborted) await reply.finish(command ? '命令已过期，请重新发送。' : queueExpired)
      return
    }
    if (!receipt) return
    if (event?.kind === 'welcome')
      return reply.finish(
        '你好，直接发消息即可提问。发送「菜单」查看常用操作。',
        this.cards.guide(conversation, true),
      )
    if (command === '/help') return reply.finish(help(this.commands.names(), Boolean(click)))
    if (command === '/status' || command === '/result' || command === '/stop') {
      // A flood of slow history reads cannot occupy the stop slot.
      const pool = command === '/stop' ? 'stops' : 'queries'
      if (this.controls[pool] >= limits[pool])
        return reply.finish(menu ? help(this.commands.names()) : '当前控制请求过多，请稍后重试。')
      this.controls[pool]++
      try {
        let makeCard: ((status: string) => ActionCard) | undefined
        const response = await this.tasks.control(input, command, request, {
          target: click?.target,
          onStatus: menu
            ? (task, phase) => {
                makeCard = status => this.cards.task(conversation, task, phase, status)
              }
            : undefined,
        })
        if (signal.aborted) return
        if (!menu) return await reply.finish(response)
        const card = makeCard?.(response) ?? { ...this.cards.guide(conversation), detail: response }
        await reply.finish(response, card)
      } finally {
        this.controls[pool]--
      }
      return
    }
    if (command === '/new' && this.queue.has(conversation))
      return reply.finish(
        click
          ? '任务已变化，未切换会话。请发送「菜单」查看最新状态。'
          : '任务仍在执行或排队。请等待完成，或发送「停止任务」停止当前任务。',
      )
    if (command && command !== '/new' && !dispatch)
      return reply.finish('未知命令。发送「菜单」查看当前操作，或发送 /help 查看全部指令。')

    const result = await this.queue.schedule(
      dispatch ? 'command:' + input.messageId : conversation,
      request,
      async () => {
        if (dispatch) return dispatch(input, reply, request)
        const response =
          command === '/new'
            ? await this.tasks.control(input, command, request, { target: click?.target })
            : await this.run(input, reply, request, receipt)
        if (!signal.aborted) await reply.finish(response)
      },
      dispatch ? undefined : () => reply.progress('已排队，等待上一项任务结束。'),
    )
    if (result === 'done') return
    if (!command)
      await request.settle(
        receipt.skip(result === 'full' ? 'full' : (request.interruption ?? 'expired')),
      )
    if (signal.aborted) return
    if (result === 'full') return reply.finish('当前任务过多，未提交任务，请稍后重试。')
    return reply.finish(command ? '命令已过期，请重新发送。' : queueExpired)
  }

  private async run(input: Incoming, reply: Reply, request: RequestContext, receipt: Receipt) {
    reply.progress('正在处理…')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await this.tasks.run(
        input,
        value => reply.progress(value),
        request,
        receipt,
        task => {
          if (!reply.attach) return
          timer = setTimeout(() => {
            if (request.active) reply.attach?.(this.cards.task(input.conversation, task, 'running'))
          }, longTaskMs)
        },
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
