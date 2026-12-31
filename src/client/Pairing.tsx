import { useEffect, useState } from 'react'
import { Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PairRequest, PairResult } from '../status.ts'
import styles from './Settings.module.css'

export type PairKind = 'member' | 'group'
type PairResponse = PairResult | { state: 'unavailable' }
export type PairCall = (request: PairRequest, revision: number | undefined) => Promise<PairResponse>

type Props = PropsLocale<'wecomChannel'> & {
  kind: PairKind
  revision: number | undefined
  pair: PairCall
  botName: string
  existing: string[]
  onConfirm: (id: string) => void
  onClose: () => void
}

const problems = {
  busy: 'pairBusy',
  failed: 'pairFailed',
  unavailable: 'pairUnavailable',
  denied: 'pairDenied',
  expired: 'pairExpired',
  offline: 'pairOffline',
  attempts: 'pairAttempts',
  cancelled: 'pairExpired',
} as const

export function Pairing({ t, pair, kind, revision, botName, existing, onConfirm, onClose }: Props) {
  const [result, setResult] = useState<PairResponse>()
  const [copied, setCopied] = useState<boolean>()
  useEffect(() => {
    const ticket = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const cancel = () => void pair({ action: 'cancel', ticket }, revision).catch(() => {})
    async function update(action: PairRequest['action']) {
      if (!active) return
      const next = await pair({ action, ticket }, revision).catch(
        () => ({ state: 'unavailable' }) as const,
      )
      if (!active) {
        if ('code' in next) cancel()
        return
      }
      setResult(next)
      if ('code' in next) {
        timer = setTimeout(() => void update('poll'), Math.min(1000, next.remainingMs))
      } else if (next.state !== 'matched') cancel()
    }
    void Promise.resolve().then(() => update(kind))
    return () => {
      active = false
      clearTimeout(timer)
      cancel()
    }
  }, [pair, kind, revision])

  const group = kind === 'group'
  function content() {
    if (!result || result.state === 'connecting')
      return (
        <p role="status" className={styles.hint}>
          {t('connecting')}…
        </p>
      )
    if ('code' in result) {
      const command = '/bind ' + result.code
      const seconds = Math.ceil(result.remainingMs / 1000)
      return (
        <>
          <p className={styles.hint}>{t(group ? 'pairGroupHelp' : 'pairMemberHelp')}</p>
          <div className={styles.actions}>
            <code className={styles.code}>{command}</code>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void writeClipboard(command)
                  .then(setCopied)
                  .catch(() => setCopied(false))
              }
            >
              {t(copied ? 'copied' : 'copy')}
            </Button>
            <span className={styles.hint}>
              {t('remaining')} {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            </span>
          </div>
          {copied === false && <p className={styles.warning}>{t('copyFailed')}</p>}
        </>
      )
    }
    if (result.state === 'matched') {
      const id = group ? result.groupId : result.userId
      if (!id) return <p className={styles.warning}>{t('pairFailed')}</p>
      const duplicate = existing.includes(id)
      return (
        <>
          <div className={styles.identity} role="status">
            {group && (
              <div>
                ChatID <code>{result.groupId}</code>
              </div>
            )}
            <div>
              UserID <code>{result.userId}</code>
            </div>
          </div>
          {group && Boolean(botName) !== result.prefixed && (
            <p className={styles.warning}>
              {t(result.prefixed ? 'pairPrefixRequired' : 'pairPrefixRemoved')}
            </p>
          )}
          <p className={styles.hint}>{t(duplicate ? 'pairDuplicate' : 'pairReview')}</p>
          {!duplicate && (
            <div>
              <Button size="sm" variant="primary" onClick={() => onConfirm(id)}>
                {t('pairConfirm')}
              </Button>
            </div>
          )}
        </>
      )
    }
    return (
      <p role="alert" className={styles.warning}>
        {t(problems[result.state])}
      </p>
    )
  }
  return (
    <div className={styles.section}>
      <div className={styles.row}>
        <span>{t(group ? 'addGroup' : 'addMember')}</span>
        <Button size="sm" onClick={onClose}>
          {t(result && !('code' in result) ? 'close' : 'cancel')}
        </Button>
      </div>
      {content()}
    </div>
  )
}
