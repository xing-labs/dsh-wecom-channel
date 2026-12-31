// @vitest-environment happy-dom
import { act, createElement as h, type ComponentProps, type SyntheticEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { assert, expect, test, vi } from 'vitest'
import type {
  EnvironmentId,
  WorkspaceId,
  WorkspaceSnapshot,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  Menu,
  SettingsFormProps,
  SettingsSecretField,
  SettingsValueField,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { Settings, type SettingsInjected } from '../src/client/Settings.tsx'
import { zh } from '../src/client/locales.ts'
import { defaultSecretRef, restrictedPreset, type ChannelConfig } from '../src/shared.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  SettingsForm: ({ children, onSave, state, labels }: SettingsFormProps) =>
    h(
      'form',
      null,
      children,
      state.failed && h('span', null, labels.saveFailed),
      h(
        'button',
        { type: 'button', disabled: !state.dirty || state.invalid, onClick: onSave },
        labels.save,
      ),
    ),
  SettingsSecretField: ({ text, onEdit, disabled }: ComponentProps<typeof SettingsSecretField>) =>
    h('input', {
      type: 'password',
      disabled,
      value: text,
      onInput: (e: SyntheticEvent<HTMLInputElement>) => onEdit(e.currentTarget.value),
    }),
  SettingsValueField: ({
    label,
    text,
    onEdit,
    disabled,
    invalid,
  }: ComponentProps<typeof SettingsValueField>) =>
    label === zh.botId || label === zh.members || label === zh.groups
      ? h('input', {
          type: 'text',
          'aria-label': label,
          'aria-invalid': invalid,
          disabled,
          value: text,
          onInput: (e: SyntheticEvent<HTMLInputElement>) => onEdit(e.currentTarget.value),
        })
      : null,
  Switch: ({ checked, disabled, onChange }: ComponentProps<typeof Switch>) =>
    h('input', { type: 'checkbox', checked, disabled, onChange: () => onChange(!checked) }),
  Button: ({ children, disabled, onClick }: ComponentProps<'button'>) =>
    h('button', { type: 'button', disabled, onClick }, children),
  Menu: ({ items = [], selectedId, onSelect, search }: ComponentProps<typeof Menu>) =>
    h(
      'div',
      null,
      search &&
        h('input', {
          type: 'search',
          value: search.value,
          onInput: (e: SyntheticEvent<HTMLInputElement>) => search.onChange(e.currentTarget.value),
        }),
      !items.length && search?.emptyMessage,
      h(
        'select',
        {
          value: selectedId,
          onChange: (e: SyntheticEvent<HTMLSelectElement>) => onSelect?.(e.currentTarget.value),
        },
        items.map(item =>
          'type' in item
            ? h('option', { key: item.id, disabled: true }, item.type === 'label' && item.text)
            : h('option', { key: item.id, value: item.id }, item.label),
        ),
      ),
    ),
  IconChevronDownOutlineRegular: () => null,
  Tag: 'span',
}))

function formFixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = globalThis.document.createElement('div')
  const root = createRoot(container)
  const writeSecret = vi.fn<SettingsInjected['writeSecret']>().mockResolvedValue(true)
  const save = vi
    .fn<SettingsInjected['save']>()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
  const current: ChannelConfig = {
    enabled: false,
    secretRef: defaultSecretRef,
    agentPreset: restrictedPreset,
    botId: 'bot',
    botName: '',
    allowedUsers: ['a'],
    allowedGroups: [],
    workspaceId: 'work',
    modelProvider: '',
    modelId: '',
    reasoningEffort: '',
  }
  const workspaces = {
    items: [
      {
        workspaceId: current.workspaceId as WorkspaceId,
        defaultEnvironmentId: 'local' as EnvironmentId,
        path: '/work',
        title: 'work',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  } satisfies WorkspaceSnapshot
  const labels: Readonly<Record<string, string>> = zh
  const props = {
    view: 'page',
    useDocumentPortal: () => () => null,
    useDocumentViewport: () => ({ width: 1024, height: 768 }),
    t: key => labels[key] ?? key,
    useSettings: select =>
      select({ status: 'ready', writable: true, revision: 7, value: current, base: {}, user: {} }),
    useWorkspaces: select => select(workspaces),
    pair: vi.fn<SettingsInjected['pair']>().mockResolvedValue({ state: 'denied' }),
    catalog: async () => ({
      default: { provider: 'one', model: 'chat' },
      groups: ['one', 'two'].map(id => ({
        id,
        name: id === 'one' ? 'Studio A' : 'Studio B',
        models: [{ id: 'chat', name: 'Chat' }],
      })),
      routableProviders: ['one', 'two'],
      failures: [],
    }),
    describe: async () => ({ configured: false, writable: true }),
    status: async () => ({
      connection: 'error',
      issue: 'preset',
      preset: false,
      workspace: true,
      running: 1,
      queued: 2,
    }),
    save,
    writeSecret,
  } satisfies ComponentProps<typeof Settings>
  const button = (label: string) => {
    const value = Array.from(container.querySelectorAll('button')).find(
      item => item.textContent === label,
    )
    assert(value)
    return value
  }
  return { props, current, workspaces, writeSecret, save, root, container, button }
}

test('仅更换密钥时只写凭据，保存后清空输入并禁用保存按钮', async () => {
  const { props, save, writeSecret, root, container } = formFixture()
  try {
    await act(async () => root.render(h(Settings, props)))
    const input = container.querySelector<HTMLInputElement>('input[type=password]')
    const button = container.querySelector<HTMLButtonElement>('form > button')
    const toggle = container.querySelector<HTMLInputElement>('input[type=checkbox]')
    assert(input && button && toggle)
    expect(toggle.disabled).toBe(true)
    expect(container.textContent).toContain(zh.enableCredentials)
    await act(async () => {
      input.value = 'test-only'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(toggle.disabled).toBe(true)
    await act(async () => button.click())
    expect(writeSecret).toHaveBeenCalledWith('test-only', 7)
    expect(save).not.toHaveBeenCalled()
    expect(container.textContent).toContain(zh.saved)
    expect(input.value).toBe('')
    expect(button.disabled).toBe(true)
    expect(toggle.disabled).toBe(false)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('显示通道状态，凭据已写入但配置保存失败时提示部分成功，重试不重复写密钥', async () => {
  const { props, current, save, writeSecret, root, container } = formFixture()
  try {
    await act(async () => root.render(h(Settings, props)))
    expect(container.textContent).toContain('会话预设 不可用')
    expect(container.textContent).toContain('执行中 1 · 排队中 2')
    const bot = container.querySelector<HTMLInputElement>('input[type=text]')
    assert.isNotNull(bot)
    await act(async () => {
      bot.value = 'next'
      bot.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const input = container.querySelector<HTMLInputElement>('input[type=password]')
    const button = container.querySelector<HTMLButtonElement>('form > button')
    assert.isNotNull(input)
    assert.isNotNull(button)
    await act(async () => {
      input.value = 'test-only'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button.click())
    expect(container.textContent).toContain(zh.partial)
    expect(input.value).toBe('')
    expect(save).toHaveBeenCalledWith(
      {
        enabled: false,
        botId: 'next',
        botName: '',
        allowedUsers: ['a'],
        allowedGroups: [],
        workspaceId: 'work',
        modelProvider: '',
        modelId: '',
        reasoningEffort: '',
      },
      7,
    )
    await act(async () => button.click())
    expect(container.textContent).toContain(zh.saved)
    expect(save).toHaveBeenCalledTimes(2)
    expect(writeSecret).toHaveBeenCalledTimes(1)

    // DSH retains the last value and document writability when a namespace disappears.
    await act(async () => {
      input.value = 'discard-this-draft'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () =>
      root.render(
        h(Settings, {
          ...props,
          useSettings: select =>
            select({
              status: 'unavailable',
              writable: true,
              revision: 7,
              value: current,
              base: {},
              user: {},
            }),
        }),
      ),
    )
    expect(container.textContent).toContain(zh.unavailable)
    expect(container.querySelector('input[type=password]')).toBeNull()
    await act(async () => root.render(h(Settings, props)))
    expect(container.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('')
    expect(container.querySelector<HTMLButtonElement>('form > button')?.disabled).toBe(true)
    expect(writeSecret).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('首次配对无需启用机器人，失败后可重试，分别提示企微端保存和 DSH 请求问题', async () => {
  const { props, current, root, container, button } = formFixture()
  current.allowedUsers = []
  props.pair.mockImplementation(async ({ action }) =>
    action === 'cancel' ? { state: 'cancelled' } : { state: 'failed' },
  )
  try {
    await act(async () =>
      root.render(
        h(Settings, { ...props, describe: async () => ({ configured: true, writable: true }) }),
      ),
    )
    const toggle = container.querySelector<HTMLInputElement>('input[type=checkbox]')
    const members = container.querySelector<HTMLInputElement>('[aria-label="' + zh.members + '"]')
    assert(toggle && members)
    expect(toggle.disabled).toBe(true)
    expect(members.getAttribute('aria-invalid')).toBe('false')
    expect(container.textContent).toContain(zh.enableMember)
    expect(button(zh.addGroup).disabled).toBe(true)
    await act(async () => button(zh.addMember).click())
    expect(container.querySelector('[role=alert]')?.textContent).toContain('企微端保存机器人')
    await act(async () => button(zh.close).click())
    props.pair.mockRejectedValueOnce(new Error('transport failed'))
    await act(async () => button(zh.addMember).click())
    expect(container.querySelector('[role=alert]')?.textContent).toBe(zh.pairUnavailable)
    expect(toggle.checked).toBe(false)
    expect(members.value).toBe('')
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('配对确认后保留手填名单，保存首名成员后才可启用机器人或发起群配对', async () => {
  const { props, current, save, root, container, button } = formFixture()
  current.allowedUsers = []
  save.mockReset().mockImplementation(async values => {
    Object.assign(current, values)
    return true
  })
  props.pair
    .mockResolvedValueOnce({ state: 'waiting', code: '123456', remainingMs: 300000 })
    .mockResolvedValueOnce({ state: 'matched', userId: 'new', prefixed: false })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () =>
      root.render(
        h(Settings, { ...props, describe: async () => ({ configured: true, writable: true }) }),
      ),
    )
    const members = container.querySelector<HTMLInputElement>('[aria-label="' + zh.members + '"]')
    const toggle = container.querySelector<HTMLInputElement>('input[type=checkbox]')
    assert(members && toggle)
    await act(async () => {
      members.value = 'manual'
      members.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(button(zh.addGroup).disabled).toBe(true)
    expect(toggle.disabled).toBe(true)
    expect(container.textContent).toContain(zh.enableSave)
    await act(async () => button(zh.addMember).click())
    expect(container.textContent).toContain('/bind 123456')
    expect(button(zh.save).disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(container.textContent).toContain('UserID new')
    expect(container.textContent).not.toContain('123456')
    expect(members.value).toBe('manual')
    const [{ ticket }] = props.pair.mock.calls[0]
    expect(props.pair).toHaveBeenCalledWith({ action: 'poll', ticket }, 7)
    await act(async () => button(zh.pairConfirm).click())
    expect(members.value).toBe('manual, new')
    expect(toggle.disabled).toBe(true)
    expect(button(zh.addGroup).disabled).toBe(true)
    expect(save).not.toHaveBeenCalled()
    await act(async () => button(zh.save).click())
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        allowedUsers: ['manual', 'new'],
        allowedGroups: [],
      }),
      7,
    )
    expect(toggle.disabled).toBe(false)
    expect(button(zh.addGroup).disabled).toBe(false)
    await act(async () => toggle.click())
    expect(container.textContent).toContain(zh.saveToApply)
    await act(async () => button(zh.save).click())
    expect(current.enabled).toBe(true)
    await act(async () => {
      members.value = ' ， '
      members.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(button(zh.save).disabled).toBe(true)
    expect(toggle.disabled).toBe(false)
    await act(async () => toggle.click())
    expect(toggle.disabled).toBe(true)
    expect(container.textContent).toContain(zh.saveToApply)
    expect(container.textContent).not.toContain(zh.enableMember)
    await act(async () => button(zh.save).click())
    expect(current).toMatchObject({ enabled: false, allowedUsers: [] })
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

test('对话模型分组搜索后按提供方保存同名模型，失效时可改回跟随 DSH', async () => {
  const { props, current, save, root, container } = formFixture()
  save.mockReset().mockResolvedValue(true)
  current.enabled = true
  const render = async (catalog: SettingsInjected['catalog'] = props.catalog) =>
    act(async () =>
      root.render(
        h(Settings, {
          ...props,
          catalog,
          describe: async () => ({ configured: true, writable: true }),
        }),
      ),
    )
  try {
    await render()
    const menu = container.querySelectorAll('select')[1]
    const search = container.querySelector<HTMLInputElement>('input[type=search]')
    const button = container.querySelector<HTMLButtonElement>('form > button')
    assert(menu && button && search)
    const labels = () => Array.from(menu.options, option => option.textContent)
    const follow = zh.follow + ' · Chat'
    expect(labels()).toEqual([follow, 'Studio A', 'Chat', 'Studio B', 'Chat'])
    expect(menu.value).toBe('')
    const filter = async (value: string) => {
      await act(async () => {
        search.value = value
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const choose = async (index: number) => {
      await act(async () => {
        menu.selectedIndex = index
        menu.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => button.click())
    }
    await filter('Studio A')
    expect(labels()).toEqual(['Studio A', 'Chat'])
    await filter('  TWO   chAt ')
    expect(labels()).toEqual(['Studio B', 'Chat'])
    expect(button.disabled).toBe(true)
    await choose(1)
    expect(search.value).toBe('')
    const selected = { modelProvider: 'two', modelId: 'chat' }
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining(selected), 7)
    Object.assign(current, selected)
    await render()
    expect(menu.selectedIndex).toBe(4)
    await filter('no-matches')
    expect(container.textContent).toContain(zh.noModels)
    expect(container.textContent).not.toContain(zh.modelMissing)
    await filter('')
    expect(menu.selectedIndex).toBe(4)
    await render(async () => ({ ...(await props.catalog()), groups: [] }))
    expect(container.textContent).toContain(zh.modelMissing)
    await render(async () => {
      throw new Error('unavailable')
    })
    expect(container.textContent).toContain(zh.catalogFailed)
    await choose(0)
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelProvider: '', modelId: '' }),
      7,
    )
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('推理等级与提供方和模型绑定，跟随 DSH 时只展示，切换模型或恢复默认时清除覆盖', async () => {
  const { props, current, save, root, container } = formFixture()
  const levels = [
    { id: 'off', name: 'Off' },
    { id: 'high', name: 'High' },
  ]
  const catalog: SettingsInjected['catalog'] = async () => ({
    default: { provider: 'deepseek-official', model: 'chat', reasoningEffort: 'high' },
    groups: [
      {
        id: 'deepseek-official',
        name: 'Official',
        models: [
          { id: 'chat', name: 'Chat', reasoning: { efforts: levels, defaultEffort: 'high' } },
          { id: 'plain', name: 'Plain' },
        ],
      },
      {
        id: 'custom',
        name: 'Studio',
        models: [{ id: 'chat', name: 'Chat', reasoning: { efforts: levels } }],
      },
    ],
    routableProviders: ['deepseek-official', 'custom'],
    failures: [],
  })
  save.mockReset().mockImplementation(async values => {
    Object.assign(current, values)
    return true
  })
  const effort = () => container.querySelectorAll('select')[2]
  const select = async (menu: HTMLSelectElement, value: string) => {
    await act(async () => {
      menu.value = value
      menu.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  try {
    await act(async () => root.render(h(Settings, { ...props, catalog })))
    const model = container.querySelectorAll('select')[1]
    const button = container.querySelector<HTMLButtonElement>('form > button')
    assert(model && button)
    expect(container.textContent).toContain(zh.effort + 'High')
    expect(effort()).toBeUndefined()
    const custom = JSON.stringify(['custom', 'chat'])
    await select(model, custom)
    expect(Array.from(effort().options, item => item.textContent)).toEqual([
      'Default',
      'Off',
      'High',
    ])
    expect(effort().value).toBe('')
    await select(effort(), 'high')
    await select(model, custom)
    await act(async () => button.click())
    expect(current.reasoningEffort).toBe('high')
    expect(effort().value).toBe('high')
    await select(effort(), '')
    await act(async () => button.click())
    expect(current.reasoningEffort).toBe('')
    await select(effort(), 'off')
    await select(model, JSON.stringify(['deepseek-official', 'chat']))
    expect(Array.from(effort().options, item => item.textContent)).toEqual(['High'])
    expect(effort().value).toBe('high')
    expect(container.textContent).not.toContain(zh.effortMissing)
    await select(model, JSON.stringify(['deepseek-official', 'plain']))
    expect(container.textContent).not.toContain(zh.effort)
    await select(model, custom)
    await select(effort(), 'high')
    await select(model, '')
    await act(async () => button.click())
    expect(current).toMatchObject({ modelProvider: '', modelId: '', reasoningEffort: '' })
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('固定模型不再提供推理等级时允许清除失效值再启用', async () => {
  const { props, current, save, root, container } = formFixture()
  Object.assign(current, { modelProvider: 'one', modelId: 'chat', reasoningEffort: 'high' })
  save.mockReset().mockResolvedValue(true)
  try {
    await act(async () =>
      root.render(
        h(Settings, { ...props, describe: async () => ({ configured: true, writable: true }) }),
      ),
    )
    const button = container.querySelector<HTMLButtonElement>('form > button')
    const enabled = container.querySelector<HTMLInputElement>('input[type=checkbox]')
    const reset = Array.from(container.querySelectorAll('button')).find(
      item => item.textContent === zh.effortReset,
    )
    assert(button && enabled && reset)
    await act(async () => enabled.click())
    expect(container.textContent).toContain(zh.effortMissing)
    expect(button.disabled).toBe(true)
    await act(async () => reset.click())
    await act(async () => button.click())
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, modelId: 'chat', reasoningEffort: '' }),
      7,
    )
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('默认自动创建无需已有工作区，固定选择可以保存和切回，失效时须明确重选', async () => {
  const { props, current, workspaces, save, root, container } = formFixture()
  const [existing] = workspaces.items
  const render = () =>
    act(async () =>
      root.render(
        h(Settings, { ...props, describe: async () => ({ configured: true, writable: true }) }),
      ),
    )
  save.mockReset().mockResolvedValue(true)
  try {
    current.workspaceId = ''
    workspaces.items.length = 0
    await render()
    const menu = container.querySelector('select')
    const button = container.querySelector<HTMLButtonElement>('form > button')
    const toggle = container.querySelector<HTMLInputElement>('input[type=checkbox]')
    assert(menu && button && toggle)
    expect(menu.selectedOptions[0].textContent).toBe(zh.automatic)
    await act(async () => toggle.click())
    expect(button.disabled).toBe(false)
    await act(async () => button.click())
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, workspaceId: '' }),
      7,
    )
    current.enabled = true
    workspaces.items.push(existing)
    await render()
    const select = async (id: string) => {
      await act(async () => {
        menu.value = id
        menu.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    await select('work')
    await act(async () => button.click())
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'work' }), 7)
    current.workspaceId = 'work'
    await render()
    expect(menu.value).toBe('work')
    workspaces.items.length = 0
    await render()
    expect(container.textContent).toContain(zh.workspaceRequired)
    expect(button.disabled).toBe(true)
    await select('')
    await act(async () => button.click())
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, workspaceId: '' }),
      7,
    )
    expect(save).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
