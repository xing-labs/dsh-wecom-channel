import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { Binding, Bindings, TaskRef } from '../contracts/session.ts'

const taskRef = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  afterSeq: z.number().int().min(-1),
})

// Existing rows without pending are accepted. Never chain more than one predecessor.
export const bindingSchema = taskRef.extend({
  pending: z.literal(true).optional(),
  previous: taskRef.optional(),
})

export class BindingRepository implements Bindings {
  constructor(private readonly table: Pick<KvTable<string, Binding>, 'get' | 'put' | 'delete'>) {}

  get(key: string) {
    return this.table.get(key)
  }

  matches(key: string, task: TaskRef) {
    const latest = this.get(key)
    return (
      latest?.sessionId === task.sessionId &&
      latest.requestId === task.requestId &&
      latest.afterSeq === task.afterSeq
    )
  }

  stage(key: string, task: TaskRef, previous?: Binding) {
    // Only a predecessor already verified from history is staged here.
    const prior = previous && {
      sessionId: previous.sessionId,
      requestId: previous.requestId,
      afterSeq: previous.afterSeq,
    }
    return this.table.put(key, { ...task, pending: true, ...(prior && { previous: prior }) })
  }

  async confirm(key: string, task: TaskRef) {
    if (this.matches(key, task)) await this.table.put(key, task)
  }

  async rollback(key: string, task: TaskRef) {
    const staged = this.get(key)
    if (!staged?.pending || !this.matches(key, task)) return
    if (staged.previous) await this.table.put(key, staged.previous)
    else await this.remove(key)
  }

  async remove(key: string) {
    await this.table.delete(key)
  }
}
