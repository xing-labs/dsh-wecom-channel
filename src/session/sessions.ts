import type { Incoming } from '../contracts/channel.ts'
import type { RequestContext } from '../contracts/request.ts'
import type { Bindings, SessionGateway, TaskRef } from '../contracts/session.ts'

export const unavailable =
  '无法确认工作区或会话权限。请在 DSH 中检查工作区是否可用、会话是否已移出及预设是否一致。'
export const uncertain = '无法确认任务是否已受理，请先用 /status 或在 DSH 中核实，避免重复提交。'
const busy = '当前会话还有任务，请先等待完成或使用 /stop。'
const saving = '上一条操作仍在保存，请稍后重试。'

export class SessionService {
  private readonly writing = new Set<string>()

  constructor(
    private readonly gateway: SessionGateway,
    private readonly bindings: Bindings,
  ) {}

  current(key: string, task: TaskRef) {
    return this.gateway.belongs(task.sessionId) && this.bindings.matches(key, task)
  }

  // A timed-out write may still replace the binding. Fence just this
  // conversation until the write and any necessary rollback have settled.
  async write(key: string, change: () => Promise<void>) {
    this.writing.add(key)
    try {
      await change()
    } finally {
      this.writing.delete(key)
    }
  }

  async reset(key: string, request: RequestContext, expectedCursor?: number) {
    if (this.writing.has(key)) return saving
    const binding = this.bindings.get(key)
    if (binding && this.gateway.belongs(binding.sessionId)) {
      const state = await this.gateway.state(binding.sessionId, request)
      if (state.running || state.queued) return busy
      if (!this.current(key, binding)) return unavailable
      if (expectedCursor !== undefined && state.cursor !== expectedCursor)
        return '会话已变化，请重新发送「菜单」。'
    } else if (expectedCursor !== undefined) return unavailable
    await request.wait(() => this.write(key, () => this.bindings.remove(key)))
    return '已切换到新会话。下一条消息将创建 DSH 会话。'
  }

  async lookup(key: string, request: RequestContext) {
    const binding = this.bindings.get(key)
    if (!binding) return { binding }
    const status = await this.gateway.resumeStatus(binding.sessionId, request)
    if (status === 'unavailable' || !this.bindings.matches(key, binding)) return unavailable
    if (status === 'ready') return { binding }
    const notice = status === 'archived' ? '原会话已归档' : '原会话已删除'
    if (binding.pending)
      return `${notice}，无法确认上次任务是否已受理。请核实后使用 /new 新建会话。`
    // Keep the old binding for a final identity check, never as a rollback target.
    return { replacement: { binding, notice } }
  }

  async prepare({ conversation: key, text }: Incoming, request: RequestContext) {
    if (this.gateway.hasSessionReference(text))
      return '企微对话不支持 DSH 会话引用，请移除引用后重新发送。'
    if (this.writing.has(key)) return saving
    const selectModel = await this.gateway.prepareModel(request)
    if (!selectModel) return '对话模型不可用，请联系管理员检查企微插件与 DSH 的模型和推理等级设置。'
    const lookup = await this.lookup(key, request)
    if (typeof lookup === 'string') return lookup
    const { binding: previous, replacement } = lookup
    const sessionId =
      previous?.sessionId ??
      (await this.gateway.create(request, replacement ? 'replacement' : 'initial'))
    if (!sessionId) return unavailable
    // Cold activation can append host events. Include them in the ownership check.
    if (!(await this.gateway.activate(sessionId, request))) return unavailable
    const state = await this.gateway.state(sessionId, request)
    if (state.running || state.queued) return busy
    let afterSeq = state.cursor
    if (previous) {
      const last = await this.gateway.replay(previous, request)
      if (!this.current(key, previous)) return unavailable
      if (previous.pending && !last.admitted) return uncertain
      if (last.foreign || !last.end || !last.owned) return '无法继续原会话，请使用 /new 新建会话。'
      afterSeq = last.cursor
    }
    if (!this.gateway.belongs(sessionId)) return unavailable
    const cursor = selectModel(sessionId, afterSeq)
    if (cursor === undefined) return '会话已变化，请重新确认后再试。'
    return {
      task: { sessionId, requestId: request.requestId, afterSeq: cursor },
      previous,
      replacement,
    }
  }
}
