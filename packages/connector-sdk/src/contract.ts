import type { Duplex } from 'node:stream'
import type { ColumnType, DecimalType } from './column-types.ts'
import type { WireColumnBatch } from './columnar-wire.ts'
import type { ConnectionStringFormat } from './connection-string.ts'
import type { ConnectionTest, SourceReadiness } from './connection-test.ts'
import { errorMessage } from './redact.ts'

export type { ColumnType, DecimalType }

export type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'

export interface JsonSchemaProperty {
  type: JsonSchemaType | JsonSchemaType[]
  format?: string
  description?: string
  properties?: Record<string, JsonSchemaProperty>
  items?: JsonSchemaProperty
  singular?: string
  [key: string]: unknown
}

export interface StreamJsonSchema {
  $schema?: string
  type: 'object'
  properties: Record<string, JsonSchemaProperty>
  required?: string[]
  [key: string]: unknown
}

export type PartitionValue = string | number | boolean

export type Partition = Record<string, PartitionValue>

export type JsonType = 'string' | 'number' | 'boolean' | 'object' | 'array'

export interface FieldOption {
  value: string
  label: string
}

interface ChoiceOption extends FieldOption {
  description?: string
  localOnly?: LocalOnly
}

interface LocalOnly {
  hostKey: string
  defaultForLocalHost: boolean
}

export interface StreamSchema {
  name: string
  primaryKey: string[]
  columns: Record<string, ColumnType>
  jsonSchema?: StreamJsonSchema
  syncMode: 'snapshot' | 'incremental'
  cursorField?: string
  onShapeChange?: ShapeChange
  unavailable?: string
  snapshotEveryDays?: number
  sourceNames?: SourceNames
  evolvesColumns?: boolean
  defaultSelected?: boolean
}

export interface SourceNames {
  stream: string
  columnSources: Record<string, string>
}

export interface LandedName {
  name: string
  source: string
}

export interface LandedNames extends LandedName {
  columns: LandedName[]
}

export interface DiscoverRequest {
  landed: LandedNames[]
  selected?: string[]
}

export type ShapeChange = 'keep-the-table' | 'read-again'

export interface StructuredListField {
  key: string
  label: string
  type: 'string' | 'number' | 'boolean' | 'list'
  required?: boolean
  default?: boolean
  unique?: boolean
  description?: string
  placeholder?: string
  options?: true
}

export interface ConfigField {
  key: string
  label: string
  type:
    | 'string'
    | 'number'
    | 'secret'
    | 'path'
    | 'list'
    | 'boolean'
    | 'tables'
    | 'cursors'
    | 'snapshot-days'
    | 'choice'
    | 'structured_list'
  required?: boolean
  default?: boolean
  description?: string
  placeholder?: string
  options?: true
  choices?: ChoiceOption[]
  shownFor?: ShownFor
  itemLabel?: string
  fields?: StructuredListField[]
}

export function optionFieldKeys(fields: readonly ConfigField[]): string[] {
  const keys: string[] = []
  for (const field of fields) {
    if (field.options) keys.push(field.key)
    if (field.type !== 'structured_list') continue
    for (const sub of field.fields ?? []) {
      if (sub.options) keys.push(`${field.key}.${sub.key}`)
    }
  }
  return keys
}

export function findOptionField(
  fields: readonly ConfigField[],
  path: string,
): ConfigField | StructuredListField | undefined {
  const dot = path.indexOf('.')
  if (dot === -1) {
    const field = fields.find((candidate) => candidate.key === path)
    return field?.options ? field : undefined
  }
  const parentKey = path.slice(0, dot)
  const subKey = path.slice(dot + 1)
  if (subKey.includes('.')) return undefined
  const parent = fields.find(
    (candidate) => candidate.type === 'structured_list' && candidate.key === parentKey,
  )
  const sub = parent?.fields?.find((candidate) => candidate.key === subKey)
  return sub?.options ? sub : undefined
}

interface ShownFor {
  key: string
  value: string
}

export interface ResponseRule {
  status?: number[]
  header?: { name: string; equals?: string }
  body?: string
  action: 'retry' | 'skip' | 'skipStream' | 'fail'
  resetHeader?: string
  message?: string
}

export interface ArchiveLimits {
  maxCompressedBytes: number
  maxUncompressedBytes: number
  maxEntries: number
}

export interface ConnectorContext {
  config: Record<string, unknown>
  secrets: Record<string, string>
  credentialObtained?: (value: string) => void
  secretReplaced?: (key: string, value: string) => Promise<void>
  fetch: typeof fetch
  dial: Dial
  page?: BrowserPage
  log: (message: string) => void
  debug: (message: string) => void
  signal: AbortSignal
  waitingUntil?: (until: number) => void
  inspect?: (
    stream: string,
    records: unknown[],
    mappedFields: string[],
    paths?: Record<string, readonly string[]>,
  ) => void
  partitions?: { limit: number; report: (stream: string, info: PartitionReport) => void }
  ruleMatched?: (rule: ResponseRule, status: number) => void
  requestLimits?: RequestLimits
  archiveLimits?: ArchiveLimits
  trace?: (event: TraceEvent) => void
}

export interface DialAddress {
  host: string
  port: number
}

export type Dial = (address: DialAddress) => Promise<Duplex>

export interface BrowserPage {
  navigate(url: string): Promise<PageVisit>
  extract(extraction: SelectorExtraction): Promise<ExtractedPage>
}

interface SelectorField {
  selector: string
  attribute?: string
  all?: boolean
}

export interface SelectorExtraction {
  waitFor?: string
  waitMs: number
  items?: string
  fields?: Record<string, SelectorField>
  jsonScript?: { selector: string; all?: boolean }
  loadMore?: { selector: string; maxClicks: number; settleMs: number }
  scroll?: { maxScrolls: number; settleMs: number }
  next?: string
}

export interface ExtractedPage {
  items: Record<string, string | string[] | null>[]
  json?: unknown
  next: string | null
}

export interface PageVisit {
  url: string
  status: number
}

export class SignInNeeded extends Error {
  override name = 'SignInNeeded'

  constructor(connector: string, why: string) {
    super(
      `${connector} isn't signed in: ${why}. Sign in again with the source's Sign in button; the next sync ` +
        'carries on from there.',
    )
  }
}

export class RepairNeeded extends Error {
  override name = 'RepairNeeded'

  constructor(stream: string, what: string) {
    super(
      `streams.${stream} needs repair: ${what}. The site may have changed; its tables keep what the last sync ` +
        'stored. Fix with agent on the source opens a chat to repair the stream.',
    )
  }
}

export const isSignInNeeded = (error: unknown) => error instanceof Error && error.name === 'SignInNeeded'

export const isRepairNeeded = (error: unknown) => error instanceof Error && error.name === 'RepairNeeded'

export interface ParentFailure {
  parent: string
  error: string
}

export class ParentFailed extends Error {
  override name = 'ParentFailed'
  readonly parentFailure: ParentFailure

  constructor(stream: string, parent: string, cause: unknown) {
    super(parentFailedMessage(stream, parent, errorMessage(cause)), { cause })
    this.parentFailure = { parent, error: errorMessage(cause) }
  }
}

export const parentFailedMessage = (stream: string, parent: string, error: string) =>
  `streams.${stream}: couldn't read its parent stream "${parent}": ${error}`

export const isParentFailed = (error: unknown) => error instanceof Error && error.name === 'ParentFailed'

export function parentFailureOf(error: unknown): ParentFailure | null {
  if (!isParentFailed(error)) return null
  return (error as Partial<ParentFailed>).parentFailure ?? null
}

export type PartitionKind = 'partition' | 'part'

export type TraceEvent =
  | { type: 'page'; url: string; status: number | null; ms: number; error?: string }
  | { type: 'robots'; url: string }
  | { type: 'request'; method: string; url: string; status: number | null; ms: number; error?: string }
  | { type: 'retry'; attempt: number; reason: string }
  | { type: 'wait'; reason: string; ms: number }
  | { type: 'position'; stream: string; partition: Partition; from?: string; to?: string }
  | { type: 'partition'; stream: string; number: number; total: number; kind: PartitionKind }
  | { type: 'unknown_field'; stream: string; field: string }
  | { type: 'type_drift'; stream: string; column: string; columnType: ColumnType; sent: JsonType }
  | { type: 'column_widened'; stream: string; column: string; from: ColumnType; to: ColumnType }

export interface RequestLimits {
  retries: number
  timeoutMs: number
  maxRetryAfterMs: number
  run: string
  backoffMs?: number
}

export interface PartitionReport {
  from: string
  read: Record<string, string | number | boolean>[]
  total: number | null
}

export const DELETED_FIELD = '_deleted'

export type SchemaEvolution = {
  addColumns?: Record<string, ColumnType>
  widenColumns?: Record<string, ColumnType>
  columnSources?: Record<string, string>
}

export type ReadMessage =
  | { type: 'records'; records: Record<string, unknown>[] }
  | { type: 'columns'; batch: WireColumnBatch }
  | ({ type: 'schema' } & SchemaEvolution)
  | { type: 'checkpoint'; state: unknown; takesBack?: true; resumable?: true }
  | { type: 'skipped'; partition?: Record<string, string | number | boolean> }
  | { type: 'partitions'; partitions: Partition[] }

export interface ReadRequest {
  stream: StreamSchema
  state: unknown
  overwrite?: true
  expected?: StreamExpectations
  failedParents?: ParentFailure[]
  evolvedColumns?: Record<string, ColumnType>
  evolvedColumnSources?: Record<string, string>
}

export type SnapshotFrom = 'start' | 'checkpoint'

export type SourceReadMessage =
  | { type: 'records'; stream: string; records: Record<string, unknown>[] }
  | { type: 'columns'; stream: string; batch: WireColumnBatch }
  | { type: 'checkpoint'; state: unknown }
  | { type: 'snapshot'; stream: string; from: SnapshotFrom }
  | { type: 'snapshot-end'; stream: string }
  | { type: 'warning'; message: string }

export interface SourceReadRequest {
  streams: StreamSchema[]
  state: unknown
  committed: AsyncIterable<unknown>
  approval: ReplicationApproval
  missedChanges: string[]
}

export interface ReplicationNames {
  slot: string
  publication: string
}

export type ReplicationApproval = { status: 'approved'; names: ReplicationNames } | { status: 'not-approved' }

export interface ReadinessRequest {
  names: ReplicationNames
}

interface SettingValue {
  key: string
  value: string | number | boolean
}

export interface LeftInSource {
  what: string
  statement: string
  madeBy: 'etlo' | 'owner'
}

export interface SourceRead {
  chosenBy: SettingValue
  databaseBy: string[]
  ready(ctx: ConnectorContext, request: ReadinessRequest): Promise<SourceReadiness>
  cleanUp(ctx: ConnectorContext, request: ReadinessRequest): Promise<LeftInSource[]>
  read(ctx: ConnectorContext, request: SourceReadRequest): AsyncIterable<SourceReadMessage>
}

export interface StreamExpectations {
  rows: number
  shape?: ResponseShape
}

export interface ResponseShape {
  fields: Record<string, string>
}

export interface Connector {
  id: string
  name: string
  version: string
  description: string
  hosts: string[]
  configFields: ConfigField[]
  connectionString?: ConnectionStringFormat
  icon?: string
  check?(ctx: ConnectorContext): Promise<void>
  test?(ctx: ConnectorContext): Promise<ConnectionTest>
  discover(ctx: ConnectorContext, request: DiscoverRequest): Promise<StreamSchema[]>
  read(ctx: ConnectorContext, request: ReadRequest): AsyncIterable<ReadMessage>
  sourceRead?: SourceRead
  options?(ctx: ConnectorContext, request: OptionsRequest): Promise<OptionList>
  account?(ctx: ConnectorContext): Promise<Account>
  tables?(ctx: ConnectorContext): Promise<DatabaseTable[]>
}

export type TableKind = 'table' | 'view' | 'partitioned table'

export type Estimate = number | 'unknown'

export type ReplicaIdentity = 'carries the primary key' | 'lacks the primary key'

export interface DatabaseTable {
  schema: string
  name: string
  kind: TableKind
  estimatedRows: Estimate
  sizeBytes: Estimate
  readable: boolean
  hasPrimaryKey: boolean
  replicaIdentity: ReplicaIdentity
  cursorCandidates: string[]
}

export interface Account {
  id: string
  label: string
}

export interface OptionsRequest {
  field: string
  limit: number
}

export interface OptionList {
  options: FieldOption[]
  complete: boolean
}

export function defineConnector(connector: Connector): Connector {
  return connector
}

export async function noDial({ host, port }: DialAddress): Promise<Duplex> {
  throw new Error(
    `Nothing was connected to ${host}:${port}: this context has no dial, which only a session given a host and port has`,
  )
}
