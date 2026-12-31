import type { RequestContext } from './request.ts'
import type { TaskOutcome, TaskRef } from './session.ts'

/** Validated transport fields, before any channel authorization. */
interface MessageIdentity {
  botId: string
  messageId: string
  chatType: 'group' | 'single'
  groupId?: string
  userId: string
}

export interface TextMessage extends MessageIdentity {
  text: string
}

/** Only the leading text of a mixed group message can be used to verify a mention. */
export type Message = TextMessage | (MessageIdentity & { unsupported: true; leadingText: string })

export type Interaction = MessageIdentity &
  ({ kind: 'welcome' } | { kind: 'click'; cardId: string; key: string })

export interface ActionCard {
  id: string
  title: string
  description: string
  detail?: string
  buttons: readonly { text: string; key: string }[]
}

export interface Incoming {
  readonly messageId: string
  readonly conversation: string
  readonly userId: string
  readonly groupId?: string
  readonly text: string
}

export interface Reply {
  /** Business commands have their own lifetime and no DSH result to retrieve. */
  bindCommand?(signal: AbortSignal): void
  progress(text: string): void
  attach?(card: ActionCard): void
  finish(text: string, card?: ActionCard): Promise<void>
}

export interface Receiver {
  receive(message: Message, reply: Reply, receivedAt?: number): Promise<void>
  interact?(
    event: Interaction,
    respond: Reply['finish'],
    receivedAt: number,
    signal: AbortSignal,
  ): Promise<void>
}

export interface CommandEvent {
  readonly requestId: string
  readonly signal: AbortSignal
  readonly deadline: number
  readonly userId: string
  readonly groupId?: string
  readonly args: string
  progress(text: string): void
  reply(text: string): Promise<void>
}

export type CommandHandler = (event: CommandEvent) => void | Promise<void>

export interface CommandRegistrar {
  readonly register: (command: string, handler: CommandHandler) => () => void
}

export type Control = '/status' | '/result' | '/stop' | '/new'
export type TaskPhase = 'running' | 'waiting' | TaskOutcome

export interface ControlOptions {
  target?: TaskRef
  onStatus?: (task: TaskRef, state: TaskPhase) => void
}

export type ReceiptState =
  | 'queued'
  | 'submitting'
  | 'accepted'
  | 'uncertain'
  | 'command'
  | 'not-submitted'
export type SkipReason = 'shutdown' | 'expired' | 'full' | 'rejected' | 'failed'

export interface Receipt {
  readonly state: ReceiptState
  mark(state: 'submitting' | 'accepted' | 'uncertain'): Promise<void>
  skip(reason: SkipReason): Promise<void>
}

export interface Receipts {
  claim(input: Incoming, command: boolean): Promise<Receipt | undefined>
}

export interface TaskHandler {
  run(
    input: Incoming,
    progress: Reply['progress'],
    request: RequestContext,
    receipt: Receipt,
    accepted?: (task: TaskRef) => void,
  ): Promise<string>
  control(
    input: Incoming,
    command: Control,
    request: RequestContext,
    options?: ControlOptions,
  ): Promise<string>
}
