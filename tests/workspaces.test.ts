import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { mkdtempDisposable, readdir, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { assert, expect, test, vi } from 'vitest'
import { Router } from '../src/channel/router.ts'
import { createCommandRegistry } from '../src/channel/commands.ts'
import type { Binding } from '../src/contracts/session.ts'
import { createTasks } from '../src/runtime/tasks.ts'
import { BindingRepository } from '../src/storage/bindings.ts'
import { ReceiptStore, type ReceiptRow } from '../src/storage/receipts.ts'
import { config, memoryTable, provideModels } from './fixtures.ts'

interface Room {
  id: string
  title: string
  defaultEnvironmentId: string
  sessionIds: string[]
}

function fixture() {
  const ctx = new Context()
  provideModels(ctx)
  const rooms = new Map<string, Room>()
  const created: string[] = []
  const register = vi.fn<(path: string, title: string) => Promise<Room>>(async (path, title) => {
    const id = 'workspace-' + rooms.size
    const room = { id, title, defaultEnvironmentId: path, sessionIds: [] as string[] }
    rooms.set(id, room)
    return room
  })
  const archivedSessionIds: string[] = []
  ctx.provide('workspaceRegistry', {
    list: () => [...rooms.values()],
    get: (id: string) => rooms.get(id),
    resolveBySession: (id: string) =>
      [...rooms.values()].find(room => room.sessionIds.includes(id)),
    archivedSessionIds,
    environments: { get: (path: string) => ({ resources: [{ path }] }) },
    create: register,
  })
  const agents = new Map()
  const stored = new Set<string>()
  const prompt = vi
    .fn<Context['sessionController']['prompt']>()
    .mockResolvedValue({ accepted: true })
  ctx.provide('sessions', { get: (id: string) => agents.get(id)?.session })
  ctx.provide('sessionPersistence', {
    stat: async (id: string) => (stored.has(id) ? {} : undefined),
  })
  ctx.provide('sessionController', {
    resolveAgent: async (id: string) => ({ agent: agents.get(id) }),
    async create({ workspaceId, agentPreset }: { workspaceId: string; agentPreset: string }) {
      created.push(workspaceId)
      const sessionId = 'session-' + created.length
      stored.add(sessionId)
      agents.set(sessionId, { session: { seq: 2 }, model: { select() {} } })
      rooms.get(workspaceId)?.sessionIds.push(sessionId)
      return { sessionId, agentPreset }
    },
    state: async () => ({ cursor: 1, running: false, pendingInput: [] }),
    projections: async () => ({ kind: 'sequenced', values: { agentPreset: config.agentPreset } }),
    prompt,
    async *follow() {},
    events: async () => ({ cursor: 1, records: [], hasMore: false }),
  })
  ctx.provide('agents', agents)
  const bindings = new BindingRepository(memoryTable<Binding>())
  const receipts = new ReceiptStore(memoryTable<ReceiptRow>())
  const failure = vi.fn<() => void>()
  let count = 0
  async function start(workspaceId = '') {
    const settings = { ...config, workspaceId, botName: '', allowedGroups: ['a', 'other'] }
    const tasks = await createTasks(ctx, settings, bindings, failure)
    const router = new Router(
      settings,
      receipts,
      tasks,
      createCommandRegistry(),
      new AbortController().signal,
    )
    return async (userId: string, groupId?: string, text = 'question') => {
      let result = ''
      await router.receive(
        {
          botId: config.botId,
          messageId: String(++count),
          userId,
          groupId,
          chatType: groupId ? 'group' : 'single',
          text,
        },
        {
          progress() {},
          finish: async value => {
            result = value
          },
        },
      )
      return result
    }
  }
  function deleteSession(room: Room) {
    const [id] = room.sessionIds.splice(0, 1)
    agents.delete(id)
    stored.delete(id)
  }
  return {
    start,
    rooms,
    created,
    register,
    failure,
    agents,
    stored,
    prompt,
    deleteSession,
    archivedSessionIds,
  }
}

test.each(['删除', '归档'])(
  '%s原会话后重启，控制命令不建会话，下一条普通消息在原工作区只提交一次',
  async action => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'wecom-workspace-'))
    vi.stubEnv('DSH_HOME', home.path)
    try {
      const { start, rooms, created, register, deleteSession, archivedSessionIds, prompt } =
        fixture()
      const send = await start()
      await send('a')
      const room = rooms.get('workspace-0')
      assert.isDefined(room)
      const [old] = room.sessionIds
      if (action === '归档') archivedSessionIds.push(old)
      else deleteSession(room)
      prompt.mockClear()
      const restarted = await start()
      for (const command of ['/status', '/result', '/stop'])
        expect(await restarted('a', undefined, command)).toContain('会话已' + action)
      expect(created).toEqual([room.id])
      await restarted('a', undefined, 'new question')
      expect(register).toHaveBeenCalledOnce()
      expect(created).toEqual([room.id, room.id])
      expect(prompt).toHaveBeenCalledOnce()
      expect(prompt.mock.calls[0][0]).toMatchObject({
        sessionId: 'session-2',
        content: [{ type: 'text', text: 'new question' }],
      })
      const archived = action === '归档' ? [old] : []
      expect(archivedSessionIds).toEqual(archived)
      expect(room.sessionIds).toEqual([...archived, 'session-2'])
      expect(await restarted('a', undefined, '/status')).toContain('任务已中断')
    } finally {
      vi.unstubAllEnvs()
    }
  },
)

test('固定工作区仅在确认删除后重建，提交被拒绝也不恢复失效绑定', async () => {
  const { start, register, agents, stored, created, prompt, archivedSessionIds, rooms } = fixture()
  const room = await register('work', '工作区')
  const other = await register('other', '其他工作区')
  const send = await start(room.id)
  await send('a')
  const [old] = room.sessionIds.splice(0)
  prompt.mockClear()
  stored.delete(old)
  expect(await send('a')).toContain('无法确认')
  agents.delete(old)
  stored.add(old)
  expect(await send('a')).toContain('无法确认')
  stored.delete(old)
  other.sessionIds.push(old)
  expect(await send('a')).toContain('无法确认')
  other.sessionIds.pop()
  archivedSessionIds.push(old)
  expect(await send('a')).toContain('无法确认')
  archivedSessionIds.pop()
  rooms.delete(room.id)
  expect(await send('a')).toContain('无法确认')
  rooms.set(room.id, room)
  expect(created).toEqual([room.id])
  expect(prompt).not.toHaveBeenCalled()
  prompt.mockRejectedValueOnce(
    new RemoteError('session/agent-busy', 'rejected', { reason: 'busy' }),
  )
  expect(await send('a')).toContain('未受理')
  expect(created).toEqual([room.id, room.id])
  expect(prompt).toHaveBeenCalledOnce()
  expect(await send('a', undefined, '/status')).toContain('还没有任务')
})

test('上次提交未确认时删除会话，保留待核实绑定直到手动重置', async () => {
  const { start, register, created, prompt, deleteSession } = fixture()
  const room = await register('work', '工作区')
  const send = await start(room.id)
  prompt.mockRejectedValueOnce(new Error('ack lost'))
  expect(await send('a')).toContain('无法确认任务')
  deleteSession(room)
  expect(await send('a')).toContain('/new')
  expect(await send('a', undefined, '/result')).toContain('无法确认上次任务')
  expect(created).toHaveLength(1)
  expect(prompt).toHaveBeenCalledOnce()
  expect(await send('a', undefined, '/new')).toContain('已切换')
  await send('a')
  expect(created).toEqual([room.id, room.id])
  expect(prompt).toHaveBeenCalledTimes(2)
})

test('自动模式仅在获准的普通对话创建工作区，私聊按人、群聊按群，控制命令与重启沿用原归属', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'wecom-workspace-'))
  vi.stubEnv('DSH_HOME', home.path)
  try {
    const { start, rooms, created, register, failure } = fixture()
    const send = await start()
    await send('unknown')
    await send('a', 'unknown')
    for (const text of ['/help', '/status', '/new', '/stop', '/result', 'dsh-session:other'])
      await send('a', undefined, text)
    expect(await readdir(home.path)).toEqual([])
    await send('a')
    await send('b')
    await Promise.all([send('a', 'a'), send('b', 'a')])
    await send('a', 'other')
    expect(register).toHaveBeenCalledTimes(4)
    expect(created).toEqual([
      'workspace-0',
      'workspace-1',
      'workspace-2',
      'workspace-2',
      'workspace-3',
    ])
    const root = join(await realpath(home.path), 'wecom-workspaces')
    expect(await readdir(root)).toHaveLength(4)
    for (const [path, title] of register.mock.calls) {
      expect(dirname(path)).toBe(root)
      expect(basename(path)).toMatch(/^[a-f0-9]{64}$/u)
      expect(title).toMatch(/^企微(私聊|群聊) · [A-F0-9]{8}$/u)
    }
    const group = rooms.get('workspace-2')
    expect(group?.sessionIds).toHaveLength(2)
    if (group) group.title = '研发群'
    const restarted = await start()
    expect(await restarted('a', 'a', '/status')).toContain('任务已中断')
    expect(await restarted('a', 'a', '/new')).toContain('已切换')
    await restarted('a', 'a')
    expect(created.at(-1)).toBe('workspace-2')
    expect(group?.sessionIds).toHaveLength(3)
    expect(group?.title).toBe('研发群')
    expect(await restarted('b', 'a', '/status')).toContain('任务已中断')
    const manual = await start('workspace-1')
    await manual('a', 'a')
    expect(created.at(-1)).toBe('workspace-1')
    expect(register).toHaveBeenCalledTimes(4)
    expect(failure).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})

test('自动工作区缓存失效后按原目录查找新注册，仍须核实旧会话归属', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'wecom-workspace-'))
  vi.stubEnv('DSH_HOME', home.path)
  try {
    const { start, rooms, register, created, deleteSession, prompt } = fixture()
    const send = await start()
    await send('a')
    const old = rooms.get(created[0])
    assert.isDefined(old)
    const replacement = await register(old.defaultEnvironmentId, '同目录新注册')
    old.defaultEnvironmentId = 'other'
    expect(await send('a')).toContain('无法确认工作区或会话权限')
    expect(prompt).toHaveBeenCalledOnce()
    deleteSession(old)
    expect(await send('a', undefined, '/status')).toContain('已删除')
    await send('a')
    expect(created).toEqual([old.id, replacement.id])
    expect(register).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('自动工作区父目录指向外部目录时拒绝创建，也不回退到其他工作区', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'wecom-workspace-'))
  await using project = await mkdtempDisposable(join(tmpdir(), 'wecom-project-'))
  vi.stubEnv('DSH_HOME', home.path)
  try {
    await symlink(project.path, join(home.path, 'wecom-workspaces'), 'junction')
    const { start, failure, register } = fixture()
    await (
      await start()
    )('a')
    expect(failure).toHaveBeenCalledOnce()
    expect(register).not.toHaveBeenCalled()
    expect(await readdir(project.path)).toEqual([])
  } finally {
    vi.unstubAllEnvs()
  }
})
