import type { Account, ConfigField } from '@etlo/connector-sdk'
import { databaseMoved } from '@etlo/connector-sdk/database-moved'
import { z } from 'zod'
import type { BrowserApprovals, SecretsFrom } from '../connectors/host-binding.ts'
import { readsWholeSource, type ConnectorInfo } from '../connectors/registry.ts'
import type { SourceDef } from '../shared/types.ts'
import { deleteHandlingSchema, streamSettingsSchema } from './source-streams.ts'

const approvedPostSchema = z.object({ stream: z.string(), path: z.string() })

const acceptedHostKeysSchema = z.record(
  z.string(),
  z
    .string()
    .regex(/^SHA256:[A-Za-z0-9+/]{43}$/, 'a host key fingerprint is SHA256: and 43 characters of base64'),
)

const REPLICATION_NAME = /^etlo_[a-z0-9_]{1,58}$/

const replicationName = z
  .string()
  .regex(
    REPLICATION_NAME,
    'A replication slot or publication Etlo makes is named etlo_ and lowercase letters, digits or _',
  )

const replicationNamesSchema = z.object({ slot: replicationName, publication: replicationName })

export const createSourceInputSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  connector: z.string(),
  config: z.record(z.string(), z.unknown()),
  scheduleMinutes: z.number().optional(),
  deletes: deleteHandlingSchema.optional(),
  streams: streamSettingsSchema.optional(),
  confirmedHosts: z.array(z.string()).optional(),
  acceptedHostKeys: acceptedHostKeysSchema.optional(),
  confirmedScriptHosts: z.array(z.string()).optional(),
  approvedPosts: z.array(approvedPostSchema).optional(),
  approvedReplication: replicationNamesSchema.optional(),
})

export type CreateSourceInput = z.infer<typeof createSourceInputSchema>

export const addFromCommunityInputSchema = createSourceInputSchema.omit({ connector: true })

export type AddFromCommunityInput = z.infer<typeof addFromCommunityInputSchema>

export const sourceHostsInputSchema = createSourceInputSchema.pick({ connector: true, config: true })

export type SourceHostsInput = z.infer<typeof sourceHostsInputSchema>

export const draftInputSchema = createSourceInputSchema
  .pick({
    connector: true,
    config: true,
    confirmedHosts: true,
    acceptedHostKeys: true,
    confirmedScriptHosts: true,
    approvedPosts: true,
  })
  .extend({
    source: z.string().optional(),
    replicationNames: replicationNamesSchema.optional(),
  })

export type DraftInput = z.infer<typeof draftInputSchema>

export const fieldOptionsInputSchema = draftInputSchema.extend({ field: z.string() })

export type FieldOptionsInput = z.infer<typeof fieldOptionsInputSchema>

export const editSourceInputSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  deletes: deleteHandlingSchema.optional(),
  streams: streamSettingsSchema.optional(),
  confirmedHosts: z.array(z.string()).optional(),
  acceptedHostKeys: acceptedHostKeysSchema.optional(),
  confirmedScriptHosts: z.array(z.string()).optional(),
  approvedPosts: z.array(approvedPostSchema).optional(),
  approvedReplication: replicationNamesSchema.optional(),
})

export type EditSourceInput = z.infer<typeof editSourceInputSchema>

export function newSourceSecrets(
  typed: Record<string, string>,
  fromTest: string[],
  from?: string,
): SecretsFrom {
  if (fromTest.length === 0) return { kind: 'entered', typed }
  return { kind: 'borrowed', borrow: fromTest, typed, ...(from ? { from } : {}) }
}

export function requireSameAccount(source: SourceDef, account: Account) {
  if (!source.account || source.account.id === account.id) return
  throw new Error(
    `This token belongs to a different account (${account.label}) than ${source.name}'s ` +
      `(${source.account.label}); add a new source for that account.`,
  )
}

export function withdrawsApproval(
  connector: ConnectorInfo,
  before: SourceDef['config'],
  changes: SourceDef['config'],
) {
  if (!connector.sourceRead || !readsWholeSource(connector, before)) return false
  if (!readsWholeSource(connector, { ...before, ...changes })) return true
  return databaseMoved(connector.sourceRead.databaseBy, before, changes)
}

const TABLE_SETTINGS = new Set(['tables', 'cursors'])

function tableEntries(value: unknown) {
  if (Array.isArray(value)) return value.map(String).sort()
  if (typeof value === 'object' && value !== null) return Object.entries(value).map(String).sort()
  return []
}

export function tablesChanged(
  connector: ConnectorInfo,
  before: SourceDef['config'],
  after: SourceDef['config'],
) {
  return connector.configFields
    .filter(({ type }) => TABLE_SETTINGS.has(type))
    .some(({ key }) => tableEntries(before[key]).join('\0') !== tableEntries(after[key]).join('\0'))
}

const CONNECTION_SETTINGS = new Set<ConfigField['type']>(['string', 'number', 'path', 'boolean', 'choice'])

export function connectionChanged(
  connector: ConnectorInfo,
  before: SourceDef['config'],
  after: SourceDef['config'],
) {
  return connector.configFields
    .filter(({ type, options }) => CONNECTION_SETTINGS.has(type) && !options)
    .some(({ key }) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
}

export function approvedIn(
  input: Pick<CreateSourceInput, 'confirmedScriptHosts' | 'approvedPosts'>,
): BrowserApprovals {
  return { scriptHosts: input.confirmedScriptHosts ?? [], posts: input.approvedPosts ?? [] }
}

interface PostToApprove {
  stream: string
  path: string
  reads: string
}

interface ToApprove {
  scriptHosts: string[]
  posts: PostToApprove[]
}

export const NOTHING_TO_APPROVE: ToApprove = { scriptHosts: [], posts: [] }

export function toApprove(connector: ConnectorInfo): ToApprove {
  const { target } = connector
  if (target.kind !== 'declarative' || target.spec.transport !== 'browser') return NOTHING_TO_APPROVE
  const { spec } = target
  const posts = spec.streams.flatMap((stream) =>
    (stream.posts ?? []).map((post) => ({ stream: stream.name, ...post })),
  )
  return { scriptHosts: spec.browser.scriptHosts, posts }
}

export function slugify(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return /^[a-z]/.test(slug) ? slug : `src_${slug}`
}
