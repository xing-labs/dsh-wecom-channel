import type {
  Control,
  ControlOptions,
  Incoming,
  Receipt,
  Reply,
  SkipReason,
  TaskHandler,
} from '../contracts/channel.ts'
import type { RequestContext } from '../contracts/request.ts'
import type { Bindings, SessionGateway, TaskOutcome, TaskRef } from '../contracts/session.ts'
import { SessionService, unavailable, uncertain } from './sessions.ts'

const expired = '任务仍可在 DSH 中查看。请稍后发送 /status 或 /result 查询。'
const notSubmitted = '处理窗口已过，未提交任务，请重新发送。'
const stale = '任务已变化，本次操作未执行。请发送「菜单」查看最新状态。'
const stopFeedback: Record<TaskOutcome, string> = {
  completed: '本次任务已完成，无需停止。发送「查看结果」可获取回复。',
  stopped: '本次任务已停止，无需重复操作。',
  interrupted: '本次任务已中断，无需停止。',
  failed: '本次任务执行失败，无需停止。请在 DSH 中查看详情。',
  ended: '本次任务已结束，无需停止。',
}

export class TaskService implements TaskHandler {
  private readonly sessions: SessionService

  constructor(
    private readonly gateway: SessionGateway,
    private readonly bindings: Bindings,
  ) {
    this.sessions = new SessionService(gateway, bindings)
  }

  async control(
    { conversation: key }: Incoming,
    command: Control,
    request: RequestContext,
    { target, onStatus }: ControlOptions = {},
  ): Promise<string> {
    try {
      request.check()
      if (target && !this.bindings.matches(key, target))
        return command === '/stop'
          ? '任务已变化，未停止当前任务。请发送「菜单」查看最新状态。'
          : stale
      if (command === '/new' && !target) return await this.sessions.reset(key, request)
      const lookup = await this.sessions.lookup(key, request)
      if (typeof lookup === 'string') return lookup
      if (lookup.replacement) return `${lookup.replacement.notice}，发送普通消息即可开始新会话。`
      const { binding } = lookup
      if (!binding) return '当前会话还没有任务。直接发送问题即可开始。'
      const { sessionId, requestId } = binding
      const state = await this.gateway.state(sessionId, request, requestId)
      const turn = await this.gateway.replay(binding, request)
      // Another prompt, /new, or workspace archival can race a paged read.
      request.check()
      if (!this.sessions.current(key, binding)) return unavailable
      if (turn.foreign) return turn.describe()
      if (binding.pending && !turn.admitted && !state.requestQueued) return uncertain
      if (command === '/new') {
        // A menu can only reset the same completed, idle turn it described.
        if (!turn.owned || !turn.end || state.running || state.queued) return stale
        return await this.sessions.reset(key, request, turn.cursor)
      }
      if (command === '/stop') {
        if (turn.owned && turn.end) return stopFeedback[turn.end]
        if (!turn.owned || !this.gateway.cancel(sessionId, turn.cursor, request))
          return '没有可以安全停止的当前任务。请发送「查看进度」确认状态。'
        return '已请求停止当前任务。'
      }
      if (turn.owned && turn.end && !state.running && !state.queued) onStatus?.(binding, turn.end)
      else if (turn.owned && !turn.end && state.running) onStatus?.(binding, 'running')
      else if (!turn.end && state.requestQueued) {
        onStatus?.(binding, 'waiting')
        return '任务已排队，尚未开始执行。'
      }
      if (!turn.end) {
        if (state.pendingInput) return '等待在 DSH 中确认或补充信息。'
        if (!state.running) return '任务已中断或未被受理。请在 DSH 中核实后发送「新建会话」。'
      }
      return turn.describe(command === '/result')
    } catch (error) {
      if (!request.active) return '命令处理超时，请发送「查看进度」核实任务状态。'
      throw error
    }
  }

  async run(
    input: Incoming,
    progress: Reply['progress'],
    request: RequestContext,
    receipt: Receipt,
    accepted?: (task: TaskRef) => void,
  ): Promise<string> {
    const key = input.conversation
    try {
      request.check()
      const prepared = await this.sessions.prepare(input, request)
      if (typeof prepared === 'string') {
        await request.settle(receipt.skip(request.interruption ?? 'rejected'))
        return prepared
      }
      const { task, previous, replacement } = prepared
      request.check()
      if (replacement) progress(`${replacement.notice}，正在新会话中处理…`)
      // A queued receipt may be reclaimed after a restart. Cross this durable
      // boundary before any prompt can reach the Host.
      const marking = receipt.mark('submitting')
      await request.settle(marking)
      const interrupted = request.interruption
      if (interrupted) {
        await request.settle(marking.then(() => receipt.skip(interrupted)))
        return notSubmitted
      }
      if (replacement && !this.bindings.matches(key, replacement.binding)) {
        await request.settle(receipt.skip('rejected'))
        return '会话已变化，请重新确认后再试。'
      }
      const staging = this.bindings.stage(key, task, previous)
      await request.settle(staging)
      // Queue compensation behind the original write even when the caller
      // has stopped waiting. A late stage must never resurrect the binding.
      const reject = async (reason: SkipReason) => {
        await this.sessions.write(key, async () => {
          await staging
          await this.bindings.rollback(key, task)
        })
        await receipt.skip(reason)
      }
      if (!request.active || !this.sessions.current(key, task) || !this.gateway.canSubmit(task)) {
        await request.settle(reject(request.interruption ?? 'rejected'))
        return request.active ? '会话已变化，请使用 /new 新建会话。' : notSubmitted
      }
      const outcome = await this.gateway.prompt(task, input.text, request)
      if (outcome === 'rejected') {
        await request.settle(reject('rejected'))
        return previous ? 'DSH 未受理本次任务，已保留原会话。' : 'DSH 未受理本次任务，请稍后重试。'
      }
      if (outcome === 'uncertain' && !(await this.verify(key, task, request))) {
        await request.settle(receipt.mark('uncertain'))
        return uncertain
      }
      await request.settle(receipt.mark('accepted'))
      const current = () => this.sessions.current(key, task)
      if (!request.active) return expired
      if (!current()) return unavailable
      await request.settle(this.sessions.write(key, () => this.bindings.confirm(key, task)))
      if (!request.active) return expired
      if (!current()) return unavailable
      accepted?.(task)
      const turn = await this.gateway.follow(
        task,
        request,
        () => request.active && current(),
        progress,
      )
      if (!request.active) return expired
      if (!current()) return unavailable
      return turn?.describe(true) ?? expired
    } catch (error) {
      if (receipt.state === 'queued')
        await request.settle(receipt.skip(request.interruption ?? 'failed'))
      if (request.active) throw error
      if (receipt.state === 'accepted') return expired
      if (receipt.state === 'submitting' || receipt.state === 'uncertain') return uncertain
      return notSubmitted
    }
  }

  private async verify(key: string, task: TaskRef, request: RequestContext) {
    if (!request.active || !this.sessions.current(key, task)) return false
    // A lost acknowledgement is not a rejection. Never replay the prompt.
    const observed = await this.gateway.replay(task, request).catch(() => undefined)
    return observed?.admitted && !observed.foreign
  }
}
