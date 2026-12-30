import type { Context } from '@deepseek-ai/cordis'
import type { SessionCreateValue, SessionEventEntry } from '@deepseek-ai/dsh-api-session-controller'
import type { RequestContext } from '../contracts/request.ts'
import type { TaskRef } from '../contracts/session.ts'
import { restrictedPreset } from '../shared.ts'
import { Turn } from './turn.ts'

type Api = Context['sessionController']
const maxMessages = 64

function address(task: TaskRef) {
  return { kind: 'session', sessionId: task.sessionId as SessionCreateValue['sessionId'] } as const
}

// Pages run backwards. Pin the cut and fold the complete turn in chronological order.
export async function replay(
  api: Api,
  task: TaskRef,
  request: RequestContext,
  throughSeq?: number,
) {
  const turn = new Turn(task)
  const pages: (readonly SessionEventEntry[])[] = []
  let beforeSeq: number | undefined
  for (;;) {
    const page = await request.wait(() =>
      api.events({ address: address(task), throughSeq, beforeSeq, maxMessages }, request.signal),
    )
    if (throughSeq !== undefined && page.cursor !== throughSeq)
      throw new Error('Session history cut changed')
    throughSeq = page.cursor
    pages.push(page.records)
    const first = page.records[0]?.event.seq
    if (!page.hasMore || first === undefined || first <= task.afterSeq + 1) break
    if (beforeSeq !== undefined && first >= beforeSeq) throw new Error('Invalid session page')
    beforeSeq = first
  }
  for (const page of pages.reverse()) for (const { event } of page) turn.accept(event)
  if (turn.cursor !== throughSeq) turn.foreign = true
  return turn
}

export async function follow(
  api: Api,
  preset: string,
  task: TaskRef,
  request: RequestContext,
  current: () => boolean,
  progress: (text: string) => void,
) {
  // Tool-enabled presets can produce intermediate prose that is not a final reply.
  const stream = preset === restrictedPreset
  let turn = new Turn(task)
  for await (const frame of api.follow(
    { address: address(task), maxMessages, assistantStream: stream ? true : undefined },
    request.signal,
  )) {
    request.check()
    if (!current()) return
    const wasWaiting = turn.owned && turn.pending
    let update: string | undefined
    if (frame.type === 'snapshot') {
      if (frame.header.id !== task.sessionId || frame.projections.values.agentPreset !== preset) {
        turn.foreign = true
        return turn
      }
      if (frame.hasMore && (frame.records[0]?.event.seq ?? 0) > task.afterSeq + 1) {
        turn = await replay(api, task, request, frame.cursor)
        if (!current()) return
      } else {
        for (const { event } of frame.records) turn.accept(event)
        if (turn.cursor !== frame.cursor) turn.foreign = true
      }
      if (stream) update = turn.restore(frame.assistantStream?.activeAttempt)
    } else if (frame.type === 'event') {
      turn.accept(frame.event)
      if (turn.owned && frame.event.type === 'tool/call') update = '正在执行工具。'
    } else if (stream) {
      update = turn.delta(frame.frame)
    }
    if (turn.foreign || turn.end) return turn
    // Handle approvals already present in a snapshot as well as live events.
    // Keep the notice ahead of drafts until the last outstanding decision.
    if (turn.owned && turn.pending) update = wasWaiting ? undefined : '等待在 DSH 中确认。'
    else if (wasWaiting) update = '正在处理…'
    if (update && request.active) progress(update)
  }
}
