import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defaultSecretRef, restrictedPreset, type ChannelConfig } from '../shared.ts'

export { restrictedPreset }
export type Config = ChannelConfig

export type Fields = { [K in keyof Config]: Volatile<Config[K]> }

export const Config = z.object({
  enabled: z.boolean().default(false).description('启用企业微信长连接').volatile(),
  botId: z.string().default('').description('智能机器人 Bot ID').volatile(),
  botName: z.string().default('').description('群内 @ 前缀中的机器人显示名').volatile(),
  secretRef: z
    .string()
    .default(defaultSecretRef)
    .description('DSH 凭据引用名，禁止填写 Secret 原文')
    .volatile(),
  workspaceId: z
    .string()
    .default('')
    .description('留空按成员或群自动创建，填写 ID 则固定使用已有工作区')
    .volatile(),
  modelProvider: z.string().default('').description('企微对话的模型提供方 ID').volatile(),
  modelId: z.string().default('').description('模型 ID，与提供方同时留空时跟随 DSH').volatile(),
  reasoningEffort: z
    .string()
    .default('')
    .description('固定模型的推理等级 ID，留空使用默认等级')
    .volatile(),
  allowedUsers: z
    .array(z.string().min(1).required())
    .default([])
    .description('获准的成员 UserID')
    .volatile(),
  allowedGroups: z
    .array(z.string().min(1).required())
    .default([])
    .description('允许群聊的 ChatID，留空禁用群聊')
    .volatile(),
  agentPreset: z
    .string()
    .default(restrictedPreset)
    .description('专用 Agent 预设，默认关闭全部工具')
    .volatile(),
})

export function readConfig(fields: Fields): Config {
  return {
    enabled: fields.enabled.get(),
    botId: fields.botId.get(),
    botName: fields.botName.get(),
    secretRef: fields.secretRef.get(),
    workspaceId: fields.workspaceId.get(),
    modelProvider: fields.modelProvider.get(),
    modelId: fields.modelId.get(),
    reasoningEffort: fields.reasoningEffort.get(),
    allowedUsers: [...fields.allowedUsers.get()],
    allowedGroups: [...fields.allowedGroups.get()],
    agentPreset: fields.agentPreset.get(),
  }
}

export function validate(config: Config) {
  const model = [config.modelProvider, config.modelId]
  if (model.some(Boolean) && model.some(id => !id || id.trim() !== id))
    throw new Error('模型提供方与模型 ID 请同时填写或同时留空。')
  if (
    config.reasoningEffort &&
    (!config.modelId || config.reasoningEffort.trim() !== config.reasoningEffort)
  )
    throw new Error('请先指定固定模型，再填写有效的推理等级 ID。')
  if (config.botName.trim() !== config.botName)
    throw new Error('机器人显示名首尾不能包含空白字符。')
  const identifiers = [
    config.botId,
    ...(config.workspaceId === '' ? [] : [config.workspaceId]),
    config.agentPreset,
    ...config.allowedUsers,
    ...config.allowedGroups,
  ]
  if (identifiers.some(id => !id.trim() || id.trim() !== id) || !config.allowedUsers.length)
    throw new Error('请检查工作区 ID，并配置 Bot ID、预设和至少一名允许访问的成员。')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.secretRef))
    throw new Error('secretRef 必须是凭据引用名称。')
}
