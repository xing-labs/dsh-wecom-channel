import { randomUUID } from 'node:crypto'
import type { ActionCard, Control, TaskPhase } from '../contracts/channel.ts'
import type { TaskOutcome, TaskRef } from '../contracts/session.ts'

const actionWindowMs = 5 * 60_000
// Keep recognizing late clicks for up to 30 minutes from issue, never extending the action.
const noticeWindowMs = 25 * 60_000

type Action = Control | '/help'
interface Ticket {
  conversation: string
  expires: number
  actions: readonly Action[]
  target?: TaskRef
}

const labels: Record<Action, string> = {
  '/help': '常用指令',
  '/status': '查看进度',
  '/result': '查看结果',
  '/new': '新建会话',
  '/stop': '停止本次任务',
}

const titles: Record<TaskOutcome, string> = {
  completed: '任务已完成',
  stopped: '任务已停止',
  interrupted: '任务已中断',
  failed: '任务执行失败',
  ended: '任务已结束',
}

// Only opaque IDs reach WeCom. The conversation digest binds bot, member,
// chat, workspace, preset and allowlists. A new runtime has no old tickets.
export class Cards {
  private readonly tickets = new Map<string, Ticket>()

  private issue(
    conversation: string,
    title: string,
    description: string,
    actions: Action[],
    target?: TaskRef,
  ): ActionCard {
    const now = Date.now()
    for (const [id, ticket] of this.tickets) {
      if (ticket.expires + noticeWindowMs > now && this.tickets.size < 1024) break
      this.tickets.delete(id)
    }
    const id = randomUUID()
    this.tickets.set(id, { conversation, actions, target, expires: now + actionWindowMs })
    return {
      id,
      title,
      description,
      buttons: actions.map(action => ({ text: labels[action], key: action.slice(1) })),
    }
  }

  guide(conversation: string, welcome = false) {
    return this.issue(
      conversation,
      welcome ? '你好，直接发消息即可提问' : '常用操作',
      '发送「菜单」查看任务，发送「新建会话」重新开始。',
      ['/help'],
    )
  }

  task(conversation: string, task: TaskRef, phase: TaskPhase, status?: string): ActionCard {
    if (phase !== 'running' && phase !== 'waiting')
      return this.issue(
        conversation,
        titles[phase],
        phase === 'completed'
          ? '可以继续追问，或新建会话开始新的对话。'
          : '请在 DSH 中查看详情。新建会话会保留原记录。',
        ['/result', '/new'],
        task,
      )
    const running = phase === 'running'
    const card = this.issue(
      conversation,
      '本次任务操作',
      running ? '停止仅影响本次任务，排队中的消息将继续处理。' : '可随时查看排队进度。',
      running ? ['/status', '/stop'] : ['/status'],
      task,
    )
    if (status) card.detail = '发卡时' + status
    return card
  }

  take(conversation: string, id: string, key: string) {
    const ticket = this.tickets.get(id)
    if (!ticket || ticket.conversation !== conversation) return
    const command = ticket.actions.find(action => action.slice(1) === key)
    if (!command) return
    // Consume synchronously before waiting for DSH. Even different event IDs
    // cannot dispatch two actions from one card.
    this.tickets.delete(id)
    const now = Date.now()
    if (ticket.expires + noticeWindowMs <= now) return
    if (ticket.expires <= now) return 'expired'
    return { command, target: ticket.target, expires: ticket.expires }
  }
}
