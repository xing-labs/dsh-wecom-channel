import { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { expect, test } from 'vitest'
import { openStorage } from '../src/storage/domain.ts'

test('升级兼容旧绑定和数字回执，异常退出后仅未提交的普通消息可再次认领一次', async () => {
  const ctx = new Context()
  const binding = { sessionId: 'session', requestId: 'legacy', afterSeq: 2 }
  const row = { conversation: 'key', until: Date.now() + 60_000 }
  const receipts = {
    legacy: row.until,
    queued: { ...row, state: 'queued' },
    submitting: { ...row, state: 'submitting' },
    accepted: { ...row, state: 'accepted' },
    uncertain: { ...row, state: 'uncertain' },
    command: { ...row, state: 'command' },
  }
  const kv = {
    async open(descriptor: unknown) {
      expect(descriptor).toMatchObject({
        name: 'wecom_channel',
        version: 2,
        compatibleVersions: [1],
      })
      return {
        loadAll: async () => ({ tables: { bindings: { key: binding }, receipts }, global: null }),
        putRecord: async () => {},
        close: async () => {},
      }
    },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'test' }))
  const storage = await openStorage(ctx)
  try {
    expect(storage.bindings.get('key')).toEqual(binding)
    const claim = (messageId: string, command = false) =>
      storage.receipts.claim({ messageId, conversation: 'key', text: 'hi', userId: 'a' }, command)
    for (const id of ['legacy', 'submitting', 'accepted', 'uncertain', 'command'])
      expect(await claim(id)).toBeUndefined()
    expect(await claim('queued', true)).toBeUndefined()
    const claims = await Promise.all([claim('queued'), claim('queued')])
    expect(claims.filter(Boolean)).toHaveLength(1)
  } finally {
    await storage.close()
  }
})
