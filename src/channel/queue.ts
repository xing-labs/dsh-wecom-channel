import type { RequestContext } from '../contracts/request.ts'

export const limits = {
  concurrent: 4,
  waiting: 32,
  perConversation: 3,
  queries: 3,
  stops: 1,
} as const

interface Entry {
  key: string
  request: RequestContext
  run: () => Promise<void>
  expire: () => void
}

// A single wait list lets an idle conversation pass one whose turn is still running.
export class ConversationQueue {
  private readonly running = new Set<string>()
  private readonly pending: Entry[] = []

  get counts() {
    return { running: this.running.size, queued: this.pending.length }
  }

  has(key: string) {
    return this.running.has(key) || this.pending.some(item => item.key === key)
  }

  schedule(key: string, request: RequestContext, run: () => Promise<void>, queued?: () => void) {
    if (!request.active) return 'expired'
    const wait = this.running.has(key) || this.running.size >= limits.concurrent
    if (
      wait &&
      (!queued ||
        this.pending.length >= limits.waiting ||
        this.pending.filter(item => item.key === key).length >= limits.perConversation)
    )
      return 'full'

    return new Promise<'done' | 'expired'>((resolve, reject) => {
      const entry: Entry = {
        key,
        request,
        expire: () => {
          const index = this.pending.indexOf(entry)
          if (index >= 0) this.pending.splice(index, 1)
          resolve('expired')
        },
        run: async () => {
          try {
            await run()
            resolve('done')
          } catch (error) {
            reject(error)
          } finally {
            this.running.delete(key)
            this.pump()
          }
        },
      }
      if (wait) {
        queued?.()
        request.signal.addEventListener('abort', entry.expire, { once: true })
      }
      this.pending.push(entry)
      this.pump()
    })
  }

  private pump() {
    while (this.running.size < limits.concurrent) {
      const index = this.pending.findIndex(item => !this.running.has(item.key))
      if (index < 0) return
      const [entry] = this.pending.splice(index, 1)
      entry.request.signal.removeEventListener('abort', entry.expire)
      if (!entry.request.active) {
        entry.expire()
        continue
      }
      this.running.add(entry.key)
      void entry.run()
    }
  }
}
