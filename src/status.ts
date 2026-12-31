import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import * as z from 'zod/mini'
import { packageName } from './shared.ts'

// The periodic snapshot never contains credentials, pairing codes, identities or raw errors.
const snapshot = z.strictObject({
  connection: z.enum([
    'disabled',
    'waiting',
    'connecting',
    'online',
    'offline',
    'reconnecting',
    'conflict',
    'error',
  ]),
  workspace: z.nullable(z.boolean()),
  preset: z.nullable(z.boolean()),
  running: z.int(),
  queued: z.int(),
  issue: z.nullable(
    z.enum([
      'configuration',
      'credentials',
      'workspace',
      'preset',
      'startup',
      'connection',
      'conflict',
    ]),
  ),
})
export type ChannelStatus = z.infer<typeof snapshot>
export type ConnectionState = ChannelStatus['connection']
export const statusService = 'wecomChannelStatus'
const id = packageName + '#' + statusService + '/snapshot'
const pairId = packageName + '#' + statusService + '/pair'

const pairRequest = z.strictObject({
  action: z.enum(['member', 'group', 'poll', 'cancel']),
  ticket: z.string().check(z.regex(/^[a-f0-9]{32}$/u)),
})
const pairResult = z.union([
  z.strictObject({
    state: z.enum(['connecting', 'waiting']),
    code: z.string(),
    remainingMs: z.int(),
  }),
  z.strictObject({
    state: z.literal('matched'),
    userId: z.string(),
    groupId: z.optional(z.string()),
    prefixed: z.boolean(),
  }),
  z.strictObject({
    state: z.enum(['expired', 'busy', 'failed', 'offline', 'denied', 'cancelled', 'attempts']),
  }),
])
export type PairRequest = z.infer<typeof pairRequest>
export type PairResult = z.infer<typeof pairResult>
const pairCodec = {
  mode: 'strict',
  typeSymbol: pairId + ':request',
  create: () => pairRequest,
} as const

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    wecomChannelStatus: {
      snapshot(): Promise<RemoteResult<ChannelStatus>>
      pair(request: PairRequest): Promise<RemoteResult<PairResult>>
    }
  }
}

// Host and browser share the same descriptors and boundary validation.
export const statusRemote: TypertRemoteContribution = {
  package: packageName,
  descriptors: [
    {
      id,
      namespace: statusService,
      service: statusService,
      method: 'snapshot',
      invocation: { kind: 'direct' },
      parameters: [],
      result: { mode: 'strict', typeSymbol: id + ':result', create: () => snapshot },
    },
    {
      id: pairId,
      namespace: statusService,
      service: statusService,
      method: 'pair',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: pairCodec }],
      result: { mode: 'strict', typeSymbol: pairId + ':result', create: () => pairResult },
    },
  ],
}
