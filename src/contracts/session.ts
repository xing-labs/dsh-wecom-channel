import type { RequestContext } from './request.ts'

export interface TaskRef {
  sessionId: string
  requestId: string
  afterSeq: number
}

export interface Binding extends TaskRef {
  pending?: true
  previous?: TaskRef
}

export interface Bindings {
  get(key: string): Binding | undefined
  matches(key: string, task: TaskRef): boolean
  stage(key: string, task: TaskRef, previous?: Binding): Promise<void>
  confirm(key: string, task: TaskRef): Promise<void>
  rollback(key: string, task: TaskRef): Promise<void>
  remove(key: string): Promise<void>
}

export type TaskOutcome = 'completed' | 'stopped' | 'interrupted' | 'failed' | 'ended'

export interface TurnState {
  readonly cursor: number
  readonly owned: boolean
  readonly admitted: boolean
  readonly foreign: boolean
  readonly end?: TaskOutcome
  describe(result?: boolean): string
}

export interface SessionState {
  cursor: number
  running: boolean
  queued: boolean
  requestQueued: boolean
  pendingInput: boolean
}

/** Return the cursor after selection, or refuse if the session changed. */
type SelectModel = (id: string, cursor: number) => number | undefined

export type ResumeStatus = 'ready' | 'deleted' | 'archived' | 'unavailable'

/** Host-specific IDs, event frames and refusal codes stay inside the DSH adapter. */
export interface SessionGateway {
  hasSessionReference(text: string): boolean
  /** Validate before allocating a session. Apply only after checking its history. */
  prepareModel(request: RequestContext): Promise<SelectModel | undefined>
  activate(id: string, request: RequestContext): Promise<boolean>
  belongs(id: string): boolean
  resumeStatus(id: string, request: RequestContext): Promise<ResumeStatus>
  create(request: RequestContext, mode: 'initial' | 'replacement'): Promise<string | undefined>
  state(id: string, request: RequestContext, requestId?: string): Promise<SessionState>
  replay(task: TaskRef, request: RequestContext): Promise<TurnState>
  canSubmit(task: TaskRef): boolean
  prompt(
    task: TaskRef,
    text: string,
    request: RequestContext,
  ): Promise<'accepted' | 'rejected' | 'uncertain'>
  follow(
    task: TaskRef,
    request: RequestContext,
    current: () => boolean,
    progress: (text: string) => void,
  ): Promise<TurnState | undefined>
  cancel(id: string, cursor: number, request: RequestContext): boolean
}
