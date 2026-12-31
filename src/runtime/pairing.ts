import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { randomInt } from 'node:crypto'
import { afterBotMention } from '../channel/authorization.ts'
import type { Message } from '../contracts/channel.ts'
import type { ConnectionState, PairRequest, PairResult } from '../status.ts'
import { connect, createClient } from '../wecom/connection.ts'
import type { Config } from './config.ts'

const lifetime = 5 * 60_000
const maxAttempts = 10
export type PairOwner = { id: string; signal: AbortSignal }
type Outcome = Exclude<PairResult, { code: string }>

interface Challenge {
  owner: PairOwner
  ticket: string
  kind: 'member' | 'group'
  code: string
  expires: number
  attempts: number
  ready: boolean
  outcome?: Outcome
  disconnect?: () => void
  dispose(): void
}

// Only one request may own the bot's temporary socket. No challenge is persisted.
export class Pairing {
  private active?: Challenge

  constructor(private readonly ctx: Context) {}

  clear() {
    const current = this.active
    this.active = undefined
    current?.dispose()
    current?.disconnect?.()
  }

  private finish(current: Challenge, outcome: Outcome) {
    if (this.active !== current || current.outcome) return
    current.outcome = outcome
    const disconnect = current.disconnect
    current.disconnect = undefined
    disconnect?.()
  }

  handle(
    { action, ticket }: PairRequest,
    owner: PairOwner,
    config: Config,
    status: ConnectionState,
  ): PairResult {
    if (this.active && Date.now() >= this.active.expires) this.clear()
    const current = this.active
    if (action === 'poll' || action === 'cancel') {
      if (!current || current.owner.id !== owner.id || current.ticket !== ticket)
        return { state: 'expired' }
      if (action === 'cancel') {
        this.clear()
        return { state: 'cancelled' }
      }
      if (current.outcome) {
        this.clear()
        return current.outcome
      }
      if (config.enabled && status !== 'online') {
        this.clear()
        return { state: 'offline' }
      }
      return this.pending(current)
    }

    if (current) return { state: 'busy' }
    if (
      !config.botId.trim() ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.secretRef) ||
      (action === 'group' && !config.allowedUsers.length)
    )
      return { state: 'denied' }
    if (config.enabled ? status !== 'online' : status !== 'disabled') return { state: 'offline' }

    const cancel = () => {
      if (this.active === challenge) this.clear()
    }
    const timer = setTimeout(cancel, lifetime)
    const challenge: Challenge = {
      owner,
      ticket,
      kind: action,
      code: String(randomInt(100_000, 1_000_000)),
      expires: Date.now() + lifetime,
      attempts: 0,
      ready: config.enabled,
      dispose() {
        clearTimeout(timer)
        owner.signal.removeEventListener('abort', cancel)
      },
    }
    this.active = challenge
    owner.signal.addEventListener('abort', cancel, { once: true })
    if (!config.enabled) void this.open(challenge, config)
    return this.pending(challenge)
  }

  private pending(current: Challenge): PairResult {
    return {
      state: current.ready ? 'waiting' : 'connecting',
      code: current.code,
      remainingMs: Math.max(0, current.expires - Date.now()),
    }
  }

  private async open(current: Challenge, config: Config) {
    const fail = () => this.finish(current, { state: 'failed' })
    try {
      const secret = await this.ctx.get('credentials')?.resolve(credentialRef(config.secretRef))
      if (this.active !== current || Date.now() >= current.expires) return
      if (!secret?.value) return fail()
      const disconnect = connect(
        createClient(config.botId, secret.value),
        {
          receive: async message => {
            if (this.active === current) this.consume(message, config)
          },
        },
        state => {
          if (state === 'online') current.ready = true
          if (state === 'error' || state === 'offline' || state === 'conflict') fail()
        },
        fail,
      )
      if (this.active === current && !current.outcome) current.disconnect = disconnect
      else disconnect()
    } catch {
      fail()
    }
  }

  // Consume even invalid or expired /bind attempts. Never forward a code to a
  // model, a business command, the receipt store or a WeCom reply.
  consume(message: Message, config: Config): boolean {
    if ('unsupported' in message) return false
    const addressed = afterBotMention(message.text, config.botName)
    const command = addressed ?? message.text
    const match = /^\/bind(?:\s+|$)/u.exec(command)
    if (!match) return false
    const prefixed = addressed !== undefined
    const current = this.active
    if (!current || current.outcome || !current.ready || message.botId !== config.botId) return true
    if (Date.now() >= current.expires) {
      this.clear()
      return true
    }
    const { chatType, userId, groupId } = message
    // Each confirmed ID must remain one entry in the editable allowlist.
    if (/[\s,，]/u.test(userId) || (groupId && /[\s,，]/u.test(groupId))) return true
    if (current.kind === 'group') {
      if (chatType !== 'group' || !groupId || !config.allowedUsers.includes(userId)) return true
    } else if (chatType !== 'single' || prefixed) return true

    const code = command.slice(match[0].length)
    if (!/^\d{6}$/u.test(code)) return true
    if (code !== current.code) {
      if (++current.attempts >= maxAttempts) this.finish(current, { state: 'attempts' })
      return true
    }
    this.finish(current, {
      state: 'matched',
      userId,
      prefixed,
      ...(chatType === 'group' ? { groupId } : {}),
    })
    return true
  }
}
