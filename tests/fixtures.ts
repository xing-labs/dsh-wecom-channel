import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { Context } from '@deepseek-ai/cordis'
import type { Binding } from '../src/contracts/session.ts'
import type { ReceiptRow } from '../src/storage/receipts.ts'
import { defaultSecretRef, restrictedPreset, type ChannelConfig } from '../src/shared.ts'

export const config = {
  enabled: true,
  secretRef: defaultSecretRef,
  botId: 'bot',
  botName: '助手',
  allowedUsers: ['a', 'b'],
  allowedGroups: ['team'],
  workspaceId: 'work',
  modelProvider: '',
  modelId: '',
  reasoningEffort: '',
  agentPreset: restrictedPreset,
} satisfies ChannelConfig

export function provideModels(ctx: Context) {
  const defaults = { provider: 'host', model: 'first' }
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...defaults }) })
  ctx.provide('llm', {
    isModelInCatalog: async (provider: string, model: string) =>
      provider === 'custom' && model === 'selected',
    resolveCallConfig: async (selection: unknown) => selection,
  })
  return defaults
}

export function memoryTable<T>(entries?: [string, T][]) {
  const values = new Map(entries)
  return {
    get: key => values.get(key),
    get size() {
      return values.size
    },
    keys: () => values.keys(),
    entries: () => values.entries(),
    put: async (key, value) => {
      values.set(key, value)
    },
    delete: async key => values.delete(key),
    deleteMany: async keys => keys.filter(key => values.delete(key)).length,
    update: async (key, fn) => {
      const current = values.get(key)
      if (current === undefined) throw new Error('missing-key')
      const value = fn(current)
      values.set(key, value)
      return value
    },
  } satisfies KvTable<string, T>
}

export function memoryDomain(close = async () => {}) {
  const tables = { bindings: memoryTable<Binding>(), receipts: memoryTable<ReceiptRow>() }
  return { table: (name: keyof typeof tables) => tables[name], close }
}
