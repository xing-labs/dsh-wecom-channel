// Reserve the last ten seconds for the final WeCom acknowledgement.
export const replyWindowMs = 290_000
export const workWindowMs = replyWindowMs - 10_000

/** One absolute budget, including admission and queueing. Disposing closes all child requests. */
export class RequestContext {
  private readonly controller = new AbortController()
  private readonly timer: ReturnType<typeof setTimeout>
  private readonly writeSignal: AbortSignal
  readonly signal: AbortSignal

  constructor(
    readonly requestId: string,
    private readonly parent: AbortSignal,
    readonly receivedAt = Date.now(),
    readonly deadline = receivedAt + workWindowMs,
    drainLimit?: AbortSignal,
  ) {
    this.writeSignal = drainLimit
      ? AbortSignal.any([this.controller.signal, drainLimit])
      : this.controller.signal
    this.signal = AbortSignal.any([parent, this.writeSignal])
    this.timer = setTimeout(() => this.controller.abort(), Math.max(0, deadline - Date.now()))
  }

  get interruption() {
    if (this.parent.aborted) return 'shutdown'
    if (this.signal.aborted || Date.now() >= this.deadline) return 'expired'
    return undefined
  }

  get active() {
    return this.interruption === undefined
  }

  check() {
    this.checkSignal(this.signal)
  }

  private checkSignal(signal: AbortSignal) {
    // A busy event loop can reach an effect before the timeout callback fires.
    if (Date.now() >= this.deadline) this.controller.abort()
    signal.throwIfAborted()
  }

  // Some Host calls (including session creation) don't support cancellation. Stop
  // waiting even then. Run the continuation only after a fresh deadline check.
  wait<T>(start: () => Promise<T>): Promise<T> {
    return this.waitFor(this.signal, start)
  }

  private async waitFor<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
    this.checkSignal(signal)
    let abort: (() => void) | undefined
    try {
      const result = await new Promise<T>((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        start().then(resolve, reject)
      })
      this.checkSignal(signal)
      return result
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
    }
  }

  // Shutdown stops Host calls immediately. Keep chained writes inside the
  // router's drain window so rollback can still enqueue before storage closes.
  async settle<T>(write: Promise<T>) {
    try {
      return await this.waitFor(this.writeSignal, () => write)
    } catch (error) {
      if (this.active) throw error
      // The deadline may have passed before we subscribed to the write.
      void write.catch(() => {})
    }
  }

  [Symbol.dispose]() {
    clearTimeout(this.timer)
    this.controller.abort()
  }
}
