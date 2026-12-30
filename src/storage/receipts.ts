import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { Incoming, Receipt, Receipts, ReceiptState, SkipReason } from '../contracts/channel.ts'

// v1 receipts were just an expiration timestamp. Treat them as already handled.
export const receiptSchema = z.union([
  z.number(),
  z.object({
    until: z.number(),
    conversation: z.string(),
    state: z.enum(['queued', 'submitting', 'accepted', 'uncertain', 'command', 'not-submitted']),
    reason: z.enum(['shutdown', 'expired', 'full', 'rejected', 'failed']).optional(),
  }),
])
export type ReceiptRow = z.infer<typeof receiptSchema>

function expiry(row: ReceiptRow) {
  return typeof row === 'number' ? row : row.until
}

export class ReceiptStore implements Receipts {
  private writes = Promise.resolve()
  private nextCleanup = 0
  private readonly interrupted = new Set<string>()

  constructor(private readonly table: KvTable<string, ReceiptRow>) {
    // A single Host owns the domain. Only queued rows left by a previous
    // owner are recoverable. Live duplicates must not take a second slot.
    for (const [key, row] of table.entries()) {
      if (typeof row !== 'number' && row.state === 'queued') this.interrupted.add(key)
    }
  }

  claim(input: Incoming, command: boolean) {
    // Serialize check+put in arrival order, never the task itself.
    const result = this.writes.then(() => this.reserve(input, command))
    this.writes = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private async reserve(
    { messageId, conversation }: Incoming,
    command: boolean,
  ): Promise<Receipt | undefined> {
    const now = Date.now()
    const prior = this.table.get(messageId)
    if (prior !== undefined && expiry(prior) > now) {
      if (command || typeof prior === 'number' || prior.conversation !== conversation) return
      const retry =
        (prior.state === 'queued' && this.interrupted.has(messageId)) ||
        (prior.state === 'not-submitted' && prior.reason === 'shutdown')
      if (!retry) return
    }
    if (now >= this.nextCleanup) {
      const expired: string[] = []
      for (const [key, row] of this.table.entries()) {
        if (expiry(row) <= now) {
          expired.push(key)
          this.interrupted.delete(key)
        }
      }
      if (expired.length) await this.table.deleteMany(expired)
      this.nextCleanup = now + 3_600_000
    }
    const until = now + 86_400_000
    // Commands can affect external systems or the currently running turn.
    // Claim them once, even if the handler times out or the connection drops.
    let state: ReceiptState = command ? 'command' : 'queued'
    const write = async (next: ReceiptState, reason?: SkipReason) => {
      await this.table.put(messageId, {
        conversation,
        until,
        state: next,
        ...(reason && { reason }),
      })
      state = next
    }
    await write(state)
    this.interrupted.delete(messageId)
    return {
      get state() {
        return state
      },
      mark: write,
      skip: reason => write('not-submitted', reason),
    }
  }
}
