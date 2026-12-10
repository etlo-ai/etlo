import type { ChangeNote } from '@etlo/connector-sdk'
import type {
  MetaDatabase,
  SourceRuntime,
  StreamRecord,
  SyncedConnector,
  SyncRun,
  TableRevision,
} from '../db/meta/index.ts'
import { BrowserHostNeeded } from '../shared/browser-host-needed.ts'
import { systemClock, type Clock } from '../shared/clock.ts'
import type { ConnectorOrigin, FailureKind, SourceDef, StreamStats, SyncStatus } from '../shared/types.ts'
import { stallNote, type RunLimits } from './limits.ts'
import type { RunProgress } from './runner.ts'
import { nextSyncDue } from './schedule.ts'
import { sourceStateOf, type SourceState } from './source-state.ts'
import { sourceStreams, tableStream, type FixOptions, type SourceStream } from './stream-health.ts'

export interface SyncOutcome {
  status: SyncStatus | 'refused'
  error?: string
  records: number
  errorRows: number
  changedTables: string[]
  warnings: string[]
}

export interface SyncProgress extends Omit<RunProgress, 'commits'> {
  startedAt: string
  stopping: boolean
  queued: boolean
  notes: string[]
}

export interface FinishedRun {
  id: string
  status: SyncStatus
  error: string | null
  failure?: FailureKind
  records: number
  startedBy: string | null
  startedAt: string
  finishedAt: string | null
  note?: string
  warnings?: string[]
  notes?: string[]
  streams?: StreamStats[]
  changeNotes?: ChangeNote[]
  syncedWith?: SyncedConnector
  peakMemoryBytes?: number
}

export interface SourceTable {
  name: string
  revision: number
  rows: number
  changedAt: string
  stream: string | null
  updatedAt: string | null
}

export interface SourceOverview extends SourceDef {
  syncing: boolean
  progress: SyncProgress | null
  lastRun: FinishedRun | null
  syncedAt: string | null
  schedulePaused: boolean
  nextSyncAt?: string
  tables: SourceTable[]
  streamHealth: SourceStream[]
  state: SourceState
  connectorName: string
  connectorOrigin: ConnectorOrigin | null
  syncedWith: SyncedConnector | null
}

export interface ConnectorFacts extends FixOptions {
  name: string
  origin: ConnectorOrigin | null
  readsWebsite: boolean
  streams: string[]
}

export interface OverviewDeps {
  sources: SourceDef[]
  meta: MetaDatabase
  limits: RunLimits
  clock?: Clock
  connectorOf: (source: SourceDef) => Promise<ConnectorFacts>
  browserHostConnected: () => boolean
  isSyncing: (sourceId: string) => boolean
  syncProgress: (sourceId: string) => SyncProgress | null
}

interface OverviewReads {
  tables: TableRevision[]
  runs: SyncRun[]
  runtimes: SourceRuntime[]
  records: StreamRecord[]
  synced: (SyncedConnector & { sourceId: string })[]
}

export function tableOf(sourceId: string, table: string) {
  return table.startsWith(`${sourceId}.`)
}

function needsDesktopApp(connector: ConnectorFacts, browserHostConnected: boolean) {
  return connector.readsWebsite && !browserHostConnected
}

export function connectorRefusal(connector: ConnectorFacts, browserHostConnected: boolean) {
  return needsDesktopApp(connector, browserHostConnected)
    ? new BrowserHostNeeded(connector.name).message
    : null
}

export function toFinishedRun(run: SyncRun, limits: RunLimits): FinishedRun {
  return {
    id: run.id,
    status: run.status as SyncStatus,
    error: run.error,
    ...(run.failure ? { failure: run.failure } : {}),
    records: run.records,
    startedBy: run.startedBy,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ...(run.status === 'stalled' ? { note: stallNote(limits) } : {}),
    ...(run.warnings ? { warnings: run.warnings } : {}),
    ...(run.notes ? { notes: run.notes } : {}),
    ...(run.streams ? { streams: run.streams } : {}),
    ...(run.changeNotes ? { changeNotes: run.changeNotes } : {}),
    ...(run.syncedWith ? { syncedWith: run.syncedWith } : {}),
    ...(run.peakMemoryBytes === null ? {} : { peakMemoryBytes: run.peakMemoryBytes }),
  }
}

interface IndexedOverviewReads {
  tablesBySource: Map<string, OverviewReads['tables']>
  runBySource: Map<string, SyncRun>
  runtimeBySource: Map<string, SourceRuntime>
  recordsBySource: Map<string, StreamRecord[]>
  syncedBySource: Map<string, SyncedConnector>
}

function indexOverviewReads(reads: OverviewReads): IndexedOverviewReads {
  const tablesBySource = new Map<string, OverviewReads['tables']>()
  for (const table of reads.tables) {
    const dot = table.name.indexOf('.')
    if (dot <= 0) continue
    const schema = table.name.slice(0, dot)
    let list = tablesBySource.get(schema)
    if (!list) {
      list = []
      tablesBySource.set(schema, list)
    }
    list.push(table)
  }
  const recordsBySource = new Map<string, StreamRecord[]>()
  for (const record of reads.records) {
    let list = recordsBySource.get(record.sourceId)
    if (!list) {
      list = []
      recordsBySource.set(record.sourceId, list)
    }
    list.push(record)
  }
  return {
    tablesBySource,
    runBySource: new Map(reads.runs.map((run) => [run.sourceId, run])),
    runtimeBySource: new Map(reads.runtimes.map((runtime) => [runtime.sourceId, runtime])),
    recordsBySource,
    syncedBySource: new Map(
      reads.synced.map((entry) => [entry.sourceId, { connector: entry.connector, version: entry.version }]),
    ),
  }
}

export async function readSourceOverviews(deps: OverviewDeps): Promise<SourceOverview[]> {
  if (deps.sources.length === 0) return []
  const reads = readOverviewData(deps.meta)
  const facts = await Promise.all(
    deps.sources.map(async (source) => ({ source, connector: await deps.connectorOf(source) })),
  )
  const indexed = indexOverviewReads(reads)
  return facts.map(({ source, connector }) => buildSourceOverview(source, connector, indexed, deps))
}

function readOverviewData(meta: MetaDatabase): OverviewReads {
  return {
    tables: meta.tables.tables(),
    runs: meta.syncRuns.latestRuns(),
    runtimes: meta.sourceRuntime.all(),
    records: meta.streamRecords.of(),
    synced: meta.sourceRuntime.syncedConnectors(),
  }
}

function buildSourceOverview(
  source: SourceDef,
  connector: ConnectorFacts,
  reads: IndexedOverviewReads,
  deps: OverviewDeps,
): SourceOverview {
  const run = reads.runBySource.get(source.id)
  const runtime = reads.runtimeBySource.get(source.id)
  const schedulePaused = runtime ? runtime.schedulePaused : false
  const nextSyncAt = nextSyncAtFor(source, run, schedulePaused, deps.clock)
  const ownRecords = reads.recordsBySource.get(source.id) ?? []
  const streamHealth = sourceStreams(source, ownRecords, run?.streams ?? [], {
    editable: connector.editable,
  })
  const progress = deps.syncProgress(source.id)
  const streams = streamNamesOf(streamHealth, connector.streams, progress)
  const tables = sourceTablesOf(source.id, reads.tablesBySource.get(source.id) ?? [], streams, ownRecords)
  const syncing = deps.isSyncing(source.id)
  const lastRun = run ? toFinishedRun(run, deps.limits) : null
  const syncedAt = latestSuccess(ownRecords)
  const syncedWith = reads.syncedBySource.get(source.id) ?? null
  return {
    ...source,
    syncing,
    progress,
    lastRun,
    syncedAt,
    schedulePaused,
    ...(nextSyncAt === undefined ? {} : { nextSyncAt }),
    tables,
    streamHealth,
    state: sourceStateOf({
      syncing,
      needsDesktopApp: needsDesktopApp(connector, deps.browserHostConnected()),
      schedulePaused,
      signInNeeded: lastRun?.failure === 'sign_in',
      lastRun,
      syncedAt,
      streamHealth,
      tables,
    }),
    connectorName: connector.name,
    connectorOrigin: connector.origin,
    syncedWith,
  }
}

function streamNamesOf(
  streamHealth: SourceStream[],
  connectorStreams: string[],
  progress: SyncProgress | null,
) {
  const reading = progress?.stream ? [progress.stream] : []
  return [...new Set([...streamHealth.map(({ stream }) => stream), ...connectorStreams, ...reading])]
}

function sourceTablesOf(
  sourceId: string,
  tables: OverviewReads['tables'],
  streams: string[],
  ownRecords: StreamRecord[],
): SourceTable[] {
  const recordByStream = new Map(ownRecords.map((record) => [record.stream, record.lastSucceededAt]))
  return tables.map((t) => {
    const stream = tableStream(sourceId, streams, t.name)
    return {
      name: t.name,
      revision: t.revision,
      rows: t.rowCount,
      changedAt: t.changedAt,
      stream,
      updatedAt: stream === null ? null : (recordByStream.get(stream) ?? null),
    }
  })
}

function latestSuccess(records: StreamRecord[]) {
  let latest: string | null = null
  for (const record of records) {
    if (record.lastSucceededAt !== null && (latest === null || record.lastSucceededAt > latest)) {
      latest = record.lastSucceededAt
    }
  }
  return latest
}

function nextSyncAtFor(
  source: SourceDef,
  run: SyncRun | undefined,
  paused: boolean,
  clock: Clock = systemClock,
) {
  const due = nextSyncDue({ schedule: source.schedule, lastStartedAt: run?.startedAt, paused })
  if (due === undefined) return undefined
  return new Date(Math.max(due, clock().getTime())).toISOString()
}
