import { createHash } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { canonicalizeWatchPath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { Incoming } from '../contracts/channel.ts'
import type { RequestContext } from '../contracts/request.ts'

export async function workspaceRoot() {
  return join(await canonicalizeWatchPath(resolveDshHome()), 'wecom-workspaces')
}

// The scope survives allowlist edits, preset changes, renames and /new. A group
// shares a directory, while the conversation key still includes its sender.
export function workspaceKey(botId: string, { userId, groupId }: Incoming) {
  const scope = groupId === undefined ? 'single' : 'group'
  return createHash('sha256')
    .update(JSON.stringify([botId, scope, groupId ?? userId]))
    .digest('hex')
}

export class AutomaticWorkspace {
  private id?: WorkspaceId
  private creating?: Promise<Workspace>
  private readonly path: string

  constructor(
    private readonly registry: Context['workspaceRegistry'],
    private readonly root: string,
    key: string,
    private readonly title: string,
    private readonly onFailure: () => void,
  ) {
    this.path = join(root, key)
  }

  // Resolve by the physical directory after restart, never by a display title.
  // Recheck ownership even for cached IDs if DSH changes the environment.
  get current() {
    const cached = this.id && this.registry.get(this.id)
    if (cached && this.matches(cached)) return cached
    const workspace = this.registry.list().find(item => this.matches(item))
    this.id = workspace?.id
    return workspace
  }

  private matches(workspace: Workspace) {
    const resources = this.registry.environments.get(workspace.defaultEnvironmentId)?.resources
    return resources?.length === 1 && resources[0].path === this.path
  }

  async accessible() {
    try {
      if ((await realpath(this.path)) === this.path && (await stat(this.path)).isDirectory())
        return true
    } catch {
      // Keep filesystem details out of the reply and public diagnostics.
    }
    this.onFailure()
    return false
  }

  async ensure(request: RequestContext) {
    try {
      // Check the parent before creating anything below it. A link into a
      // project directory must not silently turn it into a WeCom workspace.
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if ((await realpath(this.root)) !== this.root) throw new Error('Invalid workspace root')
      request.check()
      await mkdir(this.path, { recursive: true, mode: 0o700 })
      if (!(await this.accessible())) return
      request.check()
      const existing = this.current
      if (existing) return existing
      this.creating ??= this.registry.create(this.path, this.title).finally(() => {
        this.creating = undefined
      })
      const workspace = await this.creating
      request.check()
      if (!this.matches(workspace)) throw new Error('Unexpected workspace resources')
      this.id = workspace.id
      return this.current
    } catch {
      request.check()
      this.onFailure()
    }
  }
}
