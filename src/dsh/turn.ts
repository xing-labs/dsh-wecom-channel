import type {
  SessionAssistantStreamAttempt,
  SessionAssistantStreamFrame,
  SessionWireEvent,
} from '@deepseek-ai/dsh-api-session-controller'
import {
  expandAssistantStream,
  type AssistantStreamRecord,
} from '@deepseek-ai/dsh-llm/assistant-stream'
import type { TaskOutcome, TaskRef, TurnState } from '../contracts/session.ts'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function outcome(kind: unknown): TaskOutcome {
  switch (kind) {
    case 'completed':
    case 'interrupted':
      return kind
    case 'aborted':
      return 'stopped'
    case 'error':
      return 'failed'
    default:
      // DSH allows plugins to extend the set of terminal reasons.
      return 'ended'
  }
}

function visibleText(message: unknown) {
  const blocks = object(message).content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map(object)
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
}

// DSH also journals local context as user messages. Only these producers can
// accompany our prompt without an RPC id. Relays, references and new producers
// cannot establish that their content belongs to the WeCom conversation.
const localContextKinds = new Set([
  'agent-instructions',
  'compact-checkpoint',
  'latest-reminder',
  'model-selection',
  'plan-mode',
  'ptc-mode',
  'repeat-tool-reminder',
  'runtime-context',
  'skill-catalog',
  'skill-invocation',
  'time-context',
  'todo-reminder',
  'tool-jobs',
  'tool-registry',
  'user-approval',
  'working-directory',
])

// Reduce one request's journal, both live and on a cold /result. A session ID
// alone is insufficient: the desktop user can submit input to the same agent.
export class Turn implements TurnState {
  cursor: number
  number?: number
  admitted = false
  foreign = false
  end?: TaskOutcome
  answer = ''
  private readonly approvals = new Set<string>()
  private unnamedApprovals = 0
  private ownedSince?: number
  private attempt?: string
  private nextIndex = 0
  private draft = ''

  constructor(private readonly task: TaskRef) {
    this.cursor = task.afterSeq
  }

  get owned() {
    return !this.foreign && this.ownedSince !== undefined
  }

  get pending() {
    return this.approvals.size > 0 || this.unnamedApprovals > 0
  }

  private inspectSource(message: unknown, claimed: boolean) {
    const source = object(object(message).source)
    if (source.form === 'relay' || source.form === 'recall') {
      this.foreign = true
      return
    }
    if (source.kind !== 'user' && source.kind !== 'retry') {
      if (typeof source.kind !== 'string' || !localContextKinds.has(source.kind))
        this.foreign = true
      return
    }
    if (source.rpcId !== this.task.requestId) {
      this.foreign = true
      return
    }
    this.admitted = true
    if (claimed && this.number !== undefined && !this.end) this.ownedSince ??= this.cursor
  }

  accept(event: SessionWireEvent) {
    if (event.seq <= this.cursor) return
    if (event.seq !== this.cursor + 1) this.foreign = true
    this.cursor = event.seq
    const data = object(event.data)
    switch (event.type) {
      case 'agent-preset/selected':
        this.foreign = true
        break
      case 'agent/inbox/spliced':
        if (Array.isArray(data.inserted)) {
          for (const msg of data.inserted) this.inspectSource(msg, false)
        } else this.foreign = true
        break
      case 'turn/start':
        if (this.number !== undefined || typeof data.turn !== 'number') this.foreign = true
        else this.number = data.turn
        break
      case 'user/message':
        this.inspectSource(data, true)
        break
      case 'assistant/message':
        if (this.owned && this.number === data.turn && !this.end)
          this.answer = data.interrupted ? '' : visibleText(data.message)
        break
      case 'approval/asked':
        if (typeof data.id === 'string' && data.id) this.approvals.add(data.id)
        else this.unnamedApprovals++
        break
      case 'approval/decided':
        if (typeof data.id === 'string' && data.id) this.approvals.delete(data.id)
        else if (this.unnamedApprovals) this.unnamedApprovals--
        break
      case 'turn/end':
        if (this.number === data.turn) this.end = outcome(object(data.reason).kind)
        break
    }
  }

  private matchesAttempt(attempt: Pick<SessionAssistantStreamAttempt, 'turn' | 'startedAfterSeq'>) {
    return (
      this.ownedSince !== undefined &&
      !this.foreign &&
      !this.end &&
      attempt.turn === this.number &&
      attempt.startedAfterSeq >= this.ownedSince &&
      attempt.startedAfterSeq <= this.cursor
    )
  }

  // follow() suppresses pre-snapshot frames. Adopt their compact prefix only
  // after the durable history has proved the request and turn identity.
  restore(attempt?: SessionAssistantStreamAttempt) {
    if (!attempt || !this.matchesAttempt(attempt)) return
    try {
      const chunks = expandAssistantStream(attempt.stream as readonly AssistantStreamRecord[])
      if (chunks.length !== attempt.nextIndex) return
      this.attempt = attempt.attemptId
      this.nextIndex = attempt.nextIndex
      this.draft = chunks
        .map(({ chunk }) => (chunk.type === 'text-delta' ? chunk.text : ''))
        .join('')
      return this.draft || undefined
    } catch {
      // Invalid transient data must not prevent a durable final answer.
      this.attempt = undefined
    }
  }

  delta(frame: SessionAssistantStreamFrame): string | undefined {
    if (!this.owned || this.end) return
    if (frame.type === 'start') {
      this.attempt = this.matchesAttempt(frame) ? frame.attemptId : undefined
      this.nextIndex = 0
      this.draft = ''
      return
    }
    if (frame.attemptId !== this.attempt || frame.index < this.nextIndex) return
    if (frame.type === 'end' || frame.index !== this.nextIndex) {
      this.attempt = undefined
      return
    }
    this.nextIndex++
    const chunk = object(frame.chunk)
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      this.draft += chunk.text
      return this.draft
    }
  }

  describe(result = false) {
    if (this.foreign) return '会话已发生其他操作，无法确认任务归属。请用 /new 新建会话。'
    if (!this.end) return this.pending ? '等待在 DSH 中确认。' : '任务正在执行。'
    if (this.end === 'stopped') return '任务已停止。'
    if (this.end === 'interrupted') return '任务已中断。'
    if (this.end !== 'completed' || !this.owned) return '任务未成功完成，请在 DSH 中查看。'
    if (!result) return '任务已完成。发送 /result 查看结果。'
    return this.answer || '任务已完成，没有可展示的文本。'
  }
}
