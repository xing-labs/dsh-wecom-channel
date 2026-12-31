import { randomUUID } from 'node:crypto'
import type { ActionCard, Control, TaskPhase } from '../contracts/channel.ts'
import type { TaskRef } from '../contracts/session.ts'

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
      if (ticket.expires > now && this.tickets.size < 1024) break
      this.tickets.delete(id)
    }
    const id = randomUUID()
    this.tickets.set(id, { conversation, actions, target, expires: now + 300_000 })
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
    if (phase === 'completed')
      return this.issue(
        conversation,
        '最近任务已结束',
        '可以继续追问。新建会话会保留原记录。',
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
    if (ticket.expires <= Date.now()) return
    return { command, target: ticket.target, expires: ticket.expires }
  }
}
