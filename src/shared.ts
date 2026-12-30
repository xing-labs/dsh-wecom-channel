export const packageName = '@xing-labs/dsh-wecom-channel'
export const defaultSecretRef = 'WECOM_BOT_SECRET'
export const restrictedPreset = 'wecom-channel'

export interface ChannelConfig {
  enabled: boolean
  botId: string
  botName: string
  secretRef: string
  workspaceId: string
  modelProvider: string
  modelId: string
  reasoningEffort: string
  allowedUsers: string[]
  allowedGroups: string[]
  agentPreset: string
}
