import { randomUUID } from 'node:crypto'
import { replyWindowMs } from '../contracts/request.ts'
import type { ActionCard, Reply } from '../contracts/channel.ts'

function limit(text: string) {
  if (Buffer.byteLength(text) <= 20_000) return text
  const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, 19_900), { stream: true })
  return prefix + '\n\n（回复过长，完整内容请在 DSH 中查看。）'
}

// One in-flight update and one replaceable slot. Never queue deltas behind the final answer.
export function streamReply(
  send: (streamId: string, content: string, finish: boolean, card?: ActionCard) => Promise<unknown>,
  onError: () => void,
  receivedAt = Date.now(),
): Reply {
  const id = randomUUID()
  const deadline = receivedAt + replyWindowMs
  let done = false
  let latest = ''
  let cardSent = false
  let pendingCard: ActionCard | undefined
  let nextUpdate = 0
  let pending: { text: string; finish: boolean } | undefined
  let sending: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  async function deliver(text: string, finish: boolean, card?: ActionCard) {
    try {
      await send(id, limit(text), finish, card)
    } catch {
      onError()
    }
  }

  function flush(): Promise<void> | undefined {
    if (sending || !pending) return sending
    const now = Date.now()
    if (now >= deadline) {
      pending = undefined
      return
    }
    // A lone approval notice may be the last update for minutes.
    if (!pending.finish && now < nextUpdate) {
      timer ??= setTimeout(() => {
        timer = undefined
        void flush()
      }, nextUpdate - now)
      return
    }
    clearTimeout(timer)
    timer = undefined
    const { text, finish } = pending
    pending = undefined
    const card = pendingCard
    pendingCard = undefined
    // Even a lost acknowledgement can mean the card has been delivered.
    if (card) cardSent = true
    nextUpdate = now + 800
    sending = deliver(text, finish, card).then(() => {
      sending = undefined
      return flush()
    })
    return sending
  }

  function enqueue(text: string, finish: boolean, card?: ActionCard) {
    if (done || Date.now() >= deadline || !text.trim()) return sending
    done = finish
    latest = text
    // Preserve the button across coalesced drafts, drop it on completion.
    if (!cardSent && (card || finish)) pendingCard = card
    pending = { text, finish }
    return flush()
  }

  return {
    progress(text) {
      void enqueue(text, false)
    },
    attach(card) {
      if (!cardSent && !pendingCard) void enqueue(latest, false, card)
    },
    async finish(text, card) {
      await enqueue(text, true, card)
    },
  }
}
