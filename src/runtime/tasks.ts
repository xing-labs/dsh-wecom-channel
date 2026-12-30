import type { Context } from '@deepseek-ai/cordis'
import type { Incoming, TaskHandler } from '../contracts/channel.ts'
import type { Bindings } from '../contracts/session.ts'
import { DshSessionGateway } from '../dsh/gateway.ts'
import { AutomaticWorkspace, workspaceKey, workspaceRoot } from '../dsh/workspaces.ts'
import { TaskService } from '../session/tasks.ts'
import type { Config } from './config.ts'

export async function createTasks(
  host: Context,
  config: Config,
  bindings: Bindings,
  onFailure: () => void,
): Promise<TaskHandler> {
  if (config.workspaceId) return new TaskService(new DshSessionGateway(host, config), bindings)

  const root = await workspaceRoot()
  const services = new Map<string, TaskService>()
  function forChat(input: Incoming) {
    const key = workspaceKey(config.botId, input)
    let tasks = services.get(key)
    if (!tasks) {
      const title =
        (input.groupId ? '企微群聊' : '企微私聊') + ' · ' + key.slice(0, 8).toUpperCase()
      const workspace = new AutomaticWorkspace(host.workspaceRegistry, root, key, title, onFailure)
      tasks = new TaskService(new DshSessionGateway(host, config, workspace), bindings)
      services.set(key, tasks)
    }
    return tasks
  }

  return {
    run: (input, progress, request, receipt, accepted) =>
      forChat(input).run(input, progress, request, receipt, accepted),
    control: (input, command, request, options) =>
      forChat(input).control(input, command, request, options),
  }
}
