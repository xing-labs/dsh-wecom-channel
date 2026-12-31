import { randomUUID } from 'node:crypto'
import { replyWindowMs } from '../contracts/request.ts'
import type { ActionCard, Reply } from '../contracts/channel.ts'

type ReplySource = 'task' | 'command'

function limit(text: string, source: ReplySource) {
  if (Buffer.byteLength(text) <= 20_000) return text
  const hint =
    source === 'command'
      ? '\n\n（回复过长，完整内容请在业务系统中查看。）'
      : '\n\n（回复过长，完整内容请在 DSH 中查看。）'
  const prefix = Buffer.from(text).subarray(0, 20_000 - Buffer.byteLength(hint))
  return new TextDecoder().decode(prefix, { stream: true }) + hint
}

interface Update {
  text: string
  finish: boolean
  card?: ActionCard
}

// Serialize replies for one request. Keep the latest text even when a card is due.
export function streamReply(
  send: (streamId: string, content: string, finish: boolean, card?: ActionCard) => Promise<unknown>,
  onError: (source: ReplySource) => void,
  receivedAt = Date.now(),
): Reply {
  const id = randomUUID()
  const deadline = receivedAt + replyWindowMs
  let source: ReplySource = 'task'
  let done = false
  let cardSent = false
  let attachment: Update | undefined
  let nextUpdate = 0
  let pending: Update | undefined
  let sending: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  async function deliver(text: string, finish: boolean, card?: ActionCard) {
    try {
      await send(id, limit(text, source), finish, card)
    } catch {
      onError(source)
    }
  }

  function flush(): Promise<void> | undefined {
    const next = attachment ?? pending
    if (sending || !next) return sending
    const now = Date.now()
    if (now >= deadline) {
      attachment = undefined
      pending = undefined
      return
    }
    // A lone approval notice may be the last update for minutes.
    if (!next.finish && !next.card && now < nextUpdate) {
      timer ??= setTimeout(() => {
        timer = undefined
        void flush()
      }, nextUpdate - now)
      return
    }
    clearTimeout(timer)
    timer = undefined
    const { text, finish, card } = next
    if (attachment) attachment = undefined
    else pending = undefined
    // Even a lost acknowledgement can mean the card has been delivered.
    if (card) cardSent = true
    else nextUpdate = now + 800
    sending = deliver(text, finish, card).then(() => {
      sending = undefined
      return flush()
    })
    return sending
  }

  function enqueue(text: string, finish: boolean, card?: ActionCard) {
    if (done || Date.now() >= deadline || !text.trim()) return sending
    done = finish
    if (finish) attachment = undefined
    pending = { text, finish, card: cardSent ? undefined : card }
    return flush()
  }

  return {
    bindCommand(signal) {
      source = 'command'
      // A progress update may be waiting for either the timer or a previous
      // acknowledgement. Keep a final reply already accepted by finish().
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          timer = undefined
          if (!pending?.finish) pending = undefined
        },
        { once: true },
      )
    },
    progress(text) {
      void enqueue(text, false)
    },
    attach(card) {
      if (done || cardSent || attachment) return
      attachment = { text: '', finish: false, card }
      void flush()
    },
    async finish(text, card) {
      await enqueue(text, true, card)
    },
  }
}
