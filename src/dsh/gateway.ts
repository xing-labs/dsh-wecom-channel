import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  SessionCreateRequest,
  SessionCreateValue,
  SessionRequestId,
} from '@deepseek-ai/dsh-api-session-controller'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { RequestContext } from '../contracts/request.ts'
import type { ResumeStatus, SessionGateway, TaskRef } from '../contracts/session.ts'
import type { ChannelConfig } from '../shared.ts'
import { replay, follow } from './history.ts'
import type { AutomaticWorkspace } from './workspaces.ts'

type SessionId = SessionCreateValue['sessionId']

// Only errors raised by the Host before it accepts the prompt allow rollback.
const rejections = new Set([
  'gateway/bad-request',
  'session/not-found',
  'session/model-unavailable',
  'session/agent-busy',
  'session/attachment-invalid',
  'session/invalid-time-zone',
  'agent-preset/not-found',
  'agent-preset/invalid',
  'remote-access/denied',
])

export class DshSessionGateway implements SessionGateway {
  constructor(
    private readonly ctx: Context,
    private readonly config: Pick<
      ChannelConfig,
      'workspaceId' | 'agentPreset' | 'modelProvider' | 'modelId' | 'reasoningEffort'
    >,
    private readonly automatic?: AutomaticWorkspace,
  ) {}

  private get workspace() {
    if (this.automatic) return this.automatic.current
    return this.ctx.workspaceRegistry.get(
      this.config.workspaceId as NonNullable<SessionCreateRequest['workspaceId']>,
    )
  }

  hasSessionReference(text: string) {
    // DSH expands both bare and Markdown references before the model step,
    // independently of tool permissions. Both carry a base64url payload.
    return /dsh-session:[\w-]/u.test(text)
  }

  async prepareModel(request: RequestContext) {
    const { modelProvider, modelId, reasoningEffort } = this.config
    const selection = modelId
      ? {
          provider: modelProvider,
          model: modelId,
          ...(reasoningEffort ? { reasoningEffort: ReasoningEffortId(reasoningEffort) } : {}),
        }
      : this.ctx.agentDefaultModel.currentSelection()
    try {
      const llm = this.ctx.llm
      if (modelId && !(await request.wait(() => llm.isModelInCatalog(modelProvider, modelId))))
        return
      await request.wait(() => llm.resolveCallConfig(selection, request.signal))
    } catch {
      request.check()
      return
    }

    return (id: string, cursor: number) => {
      const agent = this.idleAgent(id, cursor)
      if (!agent) return
      // sessionController.selectModel also writes the global DSH default.
      // The Agent records only this session's choice and can advance its cursor.
      request.check()
      agent.model.select(selection)
      return agent.session.seq - 1
    }
  }

  async activate(id: string, request: RequestContext) {
    if (!this.belongs(id)) return false
    const sessionId = id as SessionId
    const found = await request.wait(() => this.ctx.sessionController.resolveAgent(sessionId))
    return 'agent' in found && this.ctx.agents.get(sessionId) === found.agent
  }

  belongs(id: string) {
    const sessionId = id as SessionId
    return (
      Boolean(this.workspace?.sessionIds.includes(sessionId)) &&
      !this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
    )
  }

  // Detachment also removes membership. Match DSH's deletion check without
  // activating or reading the history of an unowned session.
  private async isDeleted(sessionId: SessionId, request: RequestContext) {
    const registry = this.ctx.workspaceRegistry
    const sessions = this.ctx.get('sessions')
    const persistence = this.ctx.get('sessionPersistence')
    if (!sessions || !persistence) return false
    const absent = () =>
      !registry.resolveBySession(sessionId) &&
      !registry.archivedSessionIds.includes(sessionId) &&
      !sessions.get(sessionId)
    if (!absent()) return false
    const stored = await request.wait(() => persistence.stat(sessionId, { signal: request.signal }))
    return stored === undefined && absent()
  }

  async resumeStatus(id: string, request: RequestContext): Promise<ResumeStatus> {
    const sessionId = id as SessionId
    const automatic = this.automatic
    if (automatic && !(await request.wait(() => automatic.accessible()))) return 'unavailable'
    const workspace = this.workspace
    if (!workspace) return 'unavailable'
    if (!workspace.sessionIds.includes(sessionId)) {
      return (await this.isDeleted(sessionId, request)) && this.workspace?.id === workspace.id
        ? 'deleted'
        : 'unavailable'
    }
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) return 'archived'
    const p = await request.wait(() =>
      this.ctx.sessionController.projections({ sessionId }, request.signal),
    )
    return p?.kind === 'sequenced' &&
      p.values.agentPreset === this.config.agentPreset &&
      this.belongs(id)
      ? 'ready'
      : 'unavailable'
  }

  async create(request: RequestContext, mode: 'initial' | 'replacement') {
    const automatic = this.automatic
    const workspace =
      automatic && mode === 'initial'
        ? await request.wait(() => automatic.ensure(request))
        : this.workspace
    if (!workspace) return
    const created = await request.wait(() =>
      this.ctx.sessionController.create({
        workspaceId: workspace.id,
        agentPreset: this.config.agentPreset,
      }),
    )
    if (created.agentPreset === this.config.agentPreset && this.belongs(created.sessionId))
      return created.sessionId
  }

  async state(id: string, request: RequestContext, requestId?: string) {
    const state = await request.wait(() =>
      this.ctx.sessionController.state({ sessionId: id as SessionId }, request.signal),
    )
    return {
      cursor: state.cursor,
      running: state.running,
      queued: Boolean(state.queue?.length),
      requestQueued:
        requestId !== undefined && Boolean(state.queue?.some(item => item.rpcId === requestId)),
      pendingInput: state.pendingInput.length > 0,
    }
  }

  private idleAgent(id: string, cursor: number) {
    const agent = this.ctx.agents.get(id as SessionId)
    if (agent && this.belongs(id) && agent.status !== 'running' && agent.session.seq === cursor + 1)
      return agent
  }

  canSubmit(task: TaskRef) {
    return Boolean(this.idleAgent(task.sessionId, task.afterSeq))
  }

  async prompt(task: TaskRef, text: string, request: RequestContext) {
    try {
      await request.wait(() =>
        this.ctx.sessionController.prompt(
          {
            sessionId: task.sessionId as SessionId,
            mode: 'queue',
            requestId: task.requestId as SessionRequestId,
            content: [{ type: 'text', text }],
          },
          request.signal,
        ),
      )
      return 'accepted' as const
    } catch (error) {
      if (rejections.has(remoteErrorOf(error)?.code ?? '')) return 'rejected' as const
      return 'uncertain' as const
    }
  }

  replay(task: TaskRef, request: RequestContext) {
    return replay(this.ctx.sessionController, task, request)
  }

  follow(
    task: TaskRef,
    request: RequestContext,
    current: () => boolean,
    progress: (text: string) => void,
  ) {
    return request.wait(() =>
      follow(this.ctx.sessionController, this.config.agentPreset, task, request, current, progress),
    )
  }

  cancel(id: string, cursor: number, request: RequestContext) {
    // cancel targets the active turn. Do not yield between these checks and cancellation.
    const sessionId = id as SessionId
    const agent = this.ctx.agents.get(sessionId)
    if (!this.belongs(id) || agent?.status !== 'running' || agent.session.seq !== cursor + 1)
      return false
    request.check()
    this.ctx.sessionController.cancel({ sessionId })
    return true
  }
}
