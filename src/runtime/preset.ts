import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { restrictedPreset } from '../shared.ts'

export async function checkPreset(host: Context, id: string) {
  try {
    const preset = await host.agentPresets.resolve(id)
    return preset.id === id && preset.broken === undefined
  } catch {
    return false
  }
}

export function registerPreset(host: Context) {
  return host.agentPresets.register({
    id: restrictedPreset,
    name: '企微受限对话',
    order: 100,
    plugins: [
      {
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: '你是企业微信中的对话助手。仅使用本次对话提供的内容回答问题。',
          complete: true,
          includeRuntimeContext: false,
        },
      },
      // The host marks the workspace path as required even when the
      // persona suppresses optional runtime context.
      { name: '@deepseek-ai/dsh-working-directory-context', config: { required: false } },
      { name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: [] } },
    ],
  })
}
