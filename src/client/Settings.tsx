import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from 'react'
import type { CredentialInfo } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelReasoning } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { WorkspaceSource } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
  SettingsForm,
  SettingsSecretField,
  SettingsValueField,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { defaultSecretRef, restrictedPreset, type ChannelConfig } from '../shared.ts'
import type { ChannelStatus } from '../status.ts'
import { Pairing, type PairCall, type PairKind } from './Pairing.tsx'
import styles from './Settings.module.css'

type Values = Omit<ChannelConfig, 'secretRef' | 'agentPreset'>
type TextField = 'botId' | 'botName' | 'allowedUsers' | 'allowedGroups'
type Draft = Omit<Values, TextField> & Record<TextField, string> & { revision: number | undefined }
type Notice = 'saved' | 'failed' | 'partial'

export interface SettingsInjected {
  hooks: {
    settings: ObservableSnapshot<ConfigFormSnapshot<ChannelConfig>>
    workspaces: WorkspaceSource
  }
  status(): Promise<ChannelStatus | undefined>
  pair: PairCall
  catalog(): Promise<ModelCatalog | undefined>
  describe(ref: string): Promise<CredentialInfo | undefined>
  writeSecret(value: string, revision: number | undefined): Promise<boolean>
  save(values: Values, revision: number | undefined): Promise<boolean>
}

type Props = PropsRuntime<'plugins.bundle.config'> &
  PropsLocale<'wecomChannel'> &
  InjectFace<SettingsInjected>

function split(value: string) {
  return [...new Set(value.split(/[\s,，]+/u).filter(Boolean))]
}

function modelChoices(groups: ModelCatalog['groups']) {
  return groups.flatMap(provider =>
    provider.models.map(model => ({
      id: JSON.stringify([provider.id, model.id]),
      provider,
      model,
      text: [provider.name, provider.id, model.name, model.id].join(' ').toLowerCase(),
    })),
  )
}

function modelOptions(
  choices: ReturnType<typeof modelChoices>,
  query: string,
  followLabel: string,
) {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
  const items: MenuEntry[] = []
  // Enter selects the first result. A model search should select a fixed route.
  if (!terms.length) items.push({ id: '', label: followLabel })
  let groupId: string | undefined
  for (const { provider, model, id, text } of choices) {
    // A standalone initial in "Studio A" should not match the "a" in "chat".
    const matches = terms.every(term =>
      terms.length > 1 && /^[a-z]$/u.test(term)
        ? text.split(/[^\p{L}\p{N}]+/u).includes(term)
        : text.includes(term),
    )
    if (!matches) continue
    if (provider.id !== groupId) {
      groupId = provider.id
      items.push({ type: 'label', id: 'provider:' + groupId, text: provider.name })
    }
    items.push({ id, label: model.name })
  }
  return items
}

function effortOptions(provider: string, reasoning: ModelReasoning, defaultLabel: string) {
  // DSH only offers Off on its own routes when the model defaults to Off.
  const hideOff = provider === 'deepseek-account' || provider === 'deepseek-official'
  const items = reasoning.efforts
    .filter(level => !hideOff || level.id !== 'off' || reasoning.defaultEffort === 'off')
    .map(level => ({ id: level.id, label: level.name }))
  if (reasoning.defaultEffort === undefined) items.unshift({ id: '', label: defaultLabel })
  return items
}

export function Settings(props: Props) {
  const state = props.useSettings(s => s)
  // An unavailable namespace can retain its last value and writable flag.
  // Unmount the editor so no credentials survive a loss of access.
  if (state.status !== 'ready' || !state.value?.secretRef)
    return (
      <p role="status" className={styles.hint}>
        {props.t(state.status === 'loading' ? 'loading' : 'unavailable')}
      </p>
    )
  return (
    <SettingsEditor key={String(state.writable)} {...props} state={state} current={state.value} />
  )
}

function SettingsEditor({
  t,
  state,
  current,
  useWorkspaces,
  catalog,
  status,
  pair,
  describe,
  writeSecret,
  save,
}: Props & { state: ConfigFormSnapshot<ChannelConfig>; current: ChannelConfig }) {
  const workspaces = useWorkspaces(s => s.items)
  const [draft, setDraft] = useState<Draft>()
  const [secret, setSecret] = useState('')
  const [credential, setCredential] = useState<{ ref: string; info?: CredentialInfo }>()
  const [runtime, setRuntime] = useState<ChannelStatus>()
  const [models, setModels] = useState<ModelCatalog | null>()
  const [modelQuery, setModelQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [challenge, setChallenge] = useState<{ kind: PairKind; revision?: number }>()
  const [notice, setNotice] = useState<Notice>()
  const id = useId()
  const ref = current.secretRef

  useEffect(() => {
    let active = true
    void catalog()
      .catch(() => undefined)
      .then(value => {
        if (active) setModels(value ?? null)
      })
    return () => {
      active = false
    }
  }, [catalog, state.revision])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      const value = await status().catch(() => undefined)
      if (!active) return
      setRuntime(value)
      timer = setTimeout(() => void refresh(), 5000)
    }
    void refresh()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [status, state.revision])

  useEffect(() => {
    let active = true
    void describe(ref)
      .then(info => {
        if (active) setCredential({ ref, info })
      })
      .catch(() => {
        if (active) setCredential({ ref })
      })
    return () => {
      active = false
    }
  }, [ref, state.revision, describe])

  const original: Draft = {
    revision: state.revision,
    botId: current.botId,
    botName: current.botName,
    workspaceId: current.workspaceId,
    modelProvider: current.modelProvider,
    modelId: current.modelId,
    reasoningEffort: current.reasoningEffort,
    enabled: current.enabled,
    allowedUsers: current.allowedUsers.join(', '),
    allowedGroups: current.allowedGroups.join(', '),
  }
  const fields = draft ?? original
  const values: Values = {
    botId: fields.botId.trim(),
    botName: fields.botName.trim(),
    enabled: fields.enabled,
    workspaceId: fields.workspaceId,
    modelProvider: fields.modelProvider,
    modelId: fields.modelId,
    reasoningEffort: fields.reasoningEffort,
    allowedUsers: split(fields.allowedUsers),
    allowedGroups: split(fields.allowedGroups),
  }
  const info = credential?.ref === ref ? credential.info : undefined
  const configured = Boolean(info?.configured)
  const external = ref !== defaultSecretRef || info?.writable === false
  const canEditSecret = !current.enabled && !external
  const secretDirty = Boolean(secret.trim())
  const pairing = state.writable && challenge?.revision === state.revision && challenge?.kind
  const disabled = saving || !state.writable || Boolean(pairing)
  const needsCredentials =
    !values.botId || values.botId !== current.botId || !configured || secretDirty
  const needsSetup =
    needsCredentials || values.botName !== current.botName || fields.revision !== state.revision
  const automatic = fields.workspaceId === ''
  const selected = workspaces.find(item => item.workspaceId === fields.workspaceId)
  const missingSecret = fields.enabled && !configured && !(canEditSecret && secretDirty)
  const missingWorkspace = !automatic && !selected
  const choices = useMemo(() => modelChoices(models?.groups ?? []), [models])
  const following = !fields.modelProvider && !fields.modelId
  const chosen = choices.find(
    item => item.provider.id === fields.modelProvider && item.model.id === fields.modelId,
  )
  const defaultModel = choices.find(
    item => item.provider.id === models?.default.provider && item.model.id === models.default.model,
  )
  const reasoning = (following ? defaultModel : chosen)?.model.reasoning
  const effortId =
    (following ? models?.default.reasoningEffort : fields.reasoningEffort) ||
    reasoning?.defaultEffort ||
    ''
  const effort = reasoning?.efforts.find(level => level.id === effortId)
  const effortLabel = effort?.name ?? (effortId || t('effortDefault'))
  const missingEffort = Boolean(fields.reasoningEffort && (following || (chosen && !effort)))
  const missingModel = Boolean(models && !following && !chosen)
  const catalogFailed = models === null || models?.groups.length === 0
  const followLabel =
    t('follow') +
    (models?.default.model ? ' · ' + (defaultModel?.model.name ?? models.default.model) : '')
  const invalid =
    (fields.enabled && (missingWorkspace || missingModel || missingEffort)) ||
    missingSecret ||
    (fields.enabled && (!values.botId || !values.allowedUsers.length))
  const configDirty =
    draft !== undefined &&
    Object.keys(values).some(key => fields[key as keyof Values] !== original[key as keyof Values])
  const dirty = secretDirty || configDirty

  function enableRequirement() {
    if (fields.enabled) return
    if (credential?.ref !== ref) return 'loading'
    if (needsCredentials) return 'enableCredentials'
    if (!values.allowedUsers.length) return 'enableMember'
    if (!current.allowedUsers.length) return 'enableSave'
  }
  const requirement = enableRequirement()
  const switchHint = fields.enabled !== current.enabled ? 'saveToApply' : requirement

  function edit(patch: Partial<Draft>) {
    setNotice(undefined)
    setDraft({ ...fields, ...patch })
  }

  function startPairing(kind: PairKind) {
    setNotice(undefined)
    setChallenge({ kind, revision: state.revision })
  }

  async function submit() {
    if (!dirty || invalid || disabled) return
    if (fields.revision !== state.revision || (secretDirty && !canEditSecret))
      return setNotice('failed')
    setSaving(true)
    setNotice(undefined)
    let written = false
    try {
      if (secretDirty) {
        if (!(await writeSecret(secret.trim(), fields.revision))) return setNotice('failed')
        written = true
        setSecret('')
        setCredential({ ref: defaultSecretRef, info: { configured: true, writable: true } })
      }
      if (configDirty && !(await save(values, fields.revision)))
        return setNotice(written ? 'partial' : 'failed')
      setDraft(undefined)
      setNotice('saved')
    } catch {
      setNotice(written ? 'partial' : 'failed')
    } finally {
      setSaving(false)
    }
  }

  function textField(key: TextField, label: string, hint?: string) {
    return (
      <SettingsValueField
        id={id + key}
        label={label}
        hint={hint}
        text={fields[key]}
        disabled={disabled}
        invalid={
          fields.enabled &&
          ((key === 'botId' && !values.botId) ||
            (key === 'allowedUsers' && !values.allowedUsers.length))
        }
        invalidLabel={t(key === 'botId' ? 'botRequired' : 'memberRequired')}
        overridden={fields[key] !== original[key]}
        overriddenLabel={t('modified')}
        resetLabel={t('reset')}
        onEdit={value => edit({ [key]: value })}
        onReset={() => edit({ [key]: original[key] })}
      />
    )
  }

  const restricted = current.agentPreset === restrictedPreset
  const availability = (value: boolean | null) =>
    value === null ? '—' : t(value ? 'ready' : 'invalid')

  return (
    <SettingsForm
      flushStart
      labels={{
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t(notice === 'partial' ? 'partial' : 'failed'),
        save: t('save'),
        saving: t('wait'),
      }}
      state={{
        available: true,
        writable: state.writable,
        dirty,
        invalid: invalid || disabled,
        saving,
        failed: notice === 'failed' || notice === 'partial',
      }}
      onSave={() => void submit()}
      onDiscard={() => {
        setDraft(undefined)
        setSecret('')
      }}
    >
      <div className={styles.section}>
        <div className={styles.row}>
          <span>{t('enabled')}</span>
          <Switch
            checked={fields.enabled}
            label={t('enabled')}
            disabled={disabled || requirement !== undefined}
            describedBy={id + 'enableHint'}
            onChange={enabled => edit({ enabled })}
          />
        </div>
        <div id={id + 'enableHint'}>
          {switchHint && <p className={styles.hint}>{t(switchHint)}</p>}
          <p className={styles.hint}>{t('info')}</p>
        </div>
      </div>
      <div className={styles.section}>
        <div className={styles.row}>
          <span>{t('runtime')}</span>
          <Tag tone={runtime?.connection === 'online' ? 'neutral' : 'warning'}>
            {runtime ? t(runtime.connection) : t('unknown')}
          </Tag>
        </div>
        {runtime && (
          <p className={styles.hint}>
            {current.workspaceId
              ? t('workspace') + ' ' + availability(runtime.workspace)
              : t('automatic')}{' '}
            · {t('preset')} {availability(runtime.preset)}
            {' · '}
            {t('running')} {runtime.running} · {t('queued')} {runtime.queued}
          </p>
        )}
        {runtime?.issue && (
          <p className={styles.warning}>
            {t('recentIssue')} ·{' '}
            {t(
              runtime.issue === 'workspace' && !current.workspaceId ? 'autoFailed' : runtime.issue,
            )}
          </p>
        )}
      </div>
      {textField('botId', t('botId'))}
      <SettingsSecretField
        id={id + 'secret'}
        label={t('secret')}
        text={secret}
        hint={[
          ref,
          t(
            external ? 'external' : current.enabled ? 'change' : configured ? 'keep' : 'secretHint',
          ),
        ].join(' · ')}
        disabled={disabled || !canEditSecret}
        configured={configured}
        stateLabel={t(credential?.ref !== ref ? 'loading' : configured ? 'configured' : 'missing')}
        onEdit={value => {
          edit({})
          setSecret(value)
        }}
      />
      {missingSecret && credential?.ref === ref && (
        <p role="status" className={styles.warning}>
          {t('secretRequired')}
        </p>
      )}
      {textField('botName', t('botName'), t('prefix'))}
      <div className={styles.section}>
        <div className={styles.row}>
          <span id={id + 'workspace'}>{t('workspace')}</span>
          <SelectionMenu
            labelId={id + 'workspace'}
            items={[
              { id: '', label: t('automatic') },
              ...workspaces.map(item => ({ id: item.workspaceId, label: item.title || item.path })),
            ]}
            selectedId={fields.workspaceId}
            disabled={disabled}
            value={automatic ? t('automatic') : selected?.title || selected?.path || t('invalid')}
            onSelect={workspaceId => edit({ workspaceId })}
          />
        </div>
        {automatic && <p className={styles.hint}>{t('automaticHint')}</p>}
        {missingWorkspace && (
          <p role="status" className={styles.warning}>
            {t('workspaceRequired')}
          </p>
        )}
        <p className={styles.hint}>
          {t('preset')}{' '}
          <Tag tone={restricted ? 'neutral' : 'warning'}>
            {restricted ? t('limited') : t('custom') + ' · ' + current.agentPreset}
          </Tag>
        </p>
      </div>
      <div className={styles.section}>
        <div className={styles.row}>
          <span id={id + 'model'}>{t('model')}</span>
          <SelectionMenu
            labelId={id + 'model'}
            search={{
              label: t('modelSearch'),
              clearLabel: t('clearSearch'),
              emptyMessage: t('noModels'),
              value: modelQuery,
              onChange: setModelQuery,
            }}
            items={modelOptions(choices, modelQuery, followLabel)}
            selectedId={following ? '' : chosen?.id}
            disabled={disabled}
            value={
              following
                ? followLabel
                : (chosen?.provider.name ?? fields.modelProvider) +
                  ' · ' +
                  (chosen?.model.name ?? fields.modelId)
            }
            onSelect={id => {
              const choice = choices.find(item => item.id === id)
              if (id && !choice) return
              if (choice && choice === chosen) return
              edit({
                modelProvider: choice?.provider.id ?? '',
                modelId: choice?.model.id ?? '',
                reasoningEffort: '',
              })
            }}
          />
        </div>
        <p className={styles.hint}>{t('modelHint')}</p>
        {(missingModel || catalogFailed) && (
          <p role="status" className={styles.warning}>
            {t(missingModel ? 'modelMissing' : 'catalogFailed')}
          </p>
        )}
      </div>
      {reasoning && (
        <div className={styles.section}>
          <div className={styles.row}>
            <span id={id + 'effort'}>{t('effort')}</span>
            {following ? (
              <Tag tone="neutral">{effortLabel}</Tag>
            ) : (
              <SelectionMenu
                labelId={id + 'effort'}
                items={effortOptions(fields.modelProvider, reasoning, t('effortDefault'))}
                selectedId={effortId}
                disabled={disabled}
                value={effortLabel}
                onSelect={reasoningEffort => {
                  if (reasoningEffort !== effortId) edit({ reasoningEffort })
                }}
              />
            )}
          </div>
          {following && <p className={styles.hint}>{t('effortFollow')}</p>}
        </div>
      )}
      {missingEffort && (
        <div className={styles.row}>
          <p role="status" className={styles.warning}>
            {t('effortMissing')}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => edit({ reasoningEffort: '' })}
          >
            {t('effortReset')}
          </Button>
        </div>
      )}
      {pairing ? (
        <Pairing
          t={t}
          kind={pairing}
          revision={state.revision}
          pair={pair}
          existing={pairing === 'member' ? values.allowedUsers : values.allowedGroups}
          botName={values.botName}
          onClose={() => setChallenge(undefined)}
          onConfirm={id => {
            const key = pairing === 'member' ? 'allowedUsers' : 'allowedGroups'
            edit({ [key]: [...values[key], id].join(', ') })
            setChallenge(undefined)
          }}
        />
      ) : (
        <div className={styles.section}>
          <div className={styles.row}>
            <span>{t('pairTitle')}</span>
            <div className={styles.actions}>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled || needsSetup}
                onClick={() => startPairing('member')}
              >
                {t('addMember')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled || needsSetup || !current.allowedUsers.length}
                onClick={() => startPairing('group')}
              >
                {t('addGroup')}
              </Button>
            </div>
          </div>
          <p className={styles.hint}>
            {t(needsSetup ? 'pairSetup' : current.enabled ? 'pairOnline' : 'pairTemporary')}
          </p>
          {!needsSetup && !current.allowedUsers.length && (
            <p className={styles.hint}>{t('pairFirstMember')}</p>
          )}
        </div>
      )}
      {textField('allowedUsers', t('members'), t('ids'))}
      {textField('allowedGroups', t('groups'), t('none'))}
      {notice === 'saved' && (
        <p role="status" className={styles.hint}>
          {t('saved')}
        </p>
      )}
    </SettingsForm>
  )
}

function SelectionMenu({
  labelId,
  items,
  search,
  selectedId,
  disabled,
  value,
  onSelect,
}: {
  labelId: string
  items: MenuEntry[]
  search?: ComponentProps<typeof Menu>['search']
  selectedId: string | undefined
  disabled: boolean
  value: string
  onSelect: (id: string) => void
}) {
  const valueId = useId()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() {
    setOpen(false)
    search?.onChange('')
  }
  return (
    <Menu
      open={open && !disabled}
      onClose={close}
      items={items}
      search={search}
      maxVisibleRows={search ? 9 : undefined}
      selectedId={selectedId}
      autoFocus
      portal
      minWidthFromAnchor
      align="end"
      onSelect={id => {
        close()
        onSelect(id)
        trigger.current?.focus({ preventScroll: true })
      }}
      anchor={
        <Button
          variant="outline"
          size="sm"
          ref={trigger}
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-labelledby={labelId + ' ' + valueId}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <span className={styles.value} id={valueId} title={value}>
            {value}
          </span>
          <IconChevronDownOutlineRegular size={14} />
        </Button>
      }
    />
  )
}
