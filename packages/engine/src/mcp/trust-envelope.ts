import type { Principal } from '../auth/principal.ts'
import type { TableColumnMisfits } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'
import type { SourceOverview } from '../sync/sync-overview.ts'

type UpstreamReads = Awaited<ReturnType<Engine['queryUpstream']>>
type ModelStatus = Awaited<ReturnType<Engine['modelStatuses']>>[number]
type ModelChecksDetail = Awaited<ReturnType<Engine['allModelChecks']>>[number]
type StreamHealth = SourceOverview['streamHealth'][number]

const OVERDUE_AFTER_SCHEDULES = 2
const MAX_ERROR_CHARS = 300

interface UpstreamStream {
  source: SourceOverview
  stream: string
  health: StreamHealth | null
  lastSucceededAt: string | null
}

type TrustWarning =
  | {
      kind: 'stream'
      source: string
      stream: string
      health: string
      lastSucceededAt: string | null
      schedule: string | null
      failure?: string
      error?: string
      message: string
    }
  | { kind: 'syncing'; source: string; since: string | null; message: string }
  | {
      kind: 'overdue'
      source: string
      stream: string
      lastSucceededAt: string
      schedule: string
      schedulePaused: boolean
      message: string
    }
  | {
      kind: 'model'
      model: string
      failedAt: string | null
      servesTableChangedAt: string | null
      error: string
      message: string
    }
  | {
      kind: 'model_checks'
      model: string
      failedChecks: string[]
      message: string
    }
  | {
      kind: 'misfits'
      table: string
      columns: Record<string, number>
      traced: boolean
      message: string
    }

export interface Trust {
  timezone: string
  asOf: string | null
  warnings?: TrustWarning[]
}

function scheduleOf(source: SourceOverview) {
  const minutes = source.schedule?.everyMinutes
  if (minutes === undefined) return null
  return minutes === 1 ? 'every minute' : `every ${minutes} minutes`
}

function shortError(error: string) {
  const line = error.split('\n')[0] ?? ''
  return line.length > MAX_ERROR_CHARS ? `${line.slice(0, MAX_ERROR_CHARS)}…` : line
}

function upstreamStreams(sources: SourceOverview[], tables: readonly string[]) {
  const streams = new Map<string, UpstreamStream>()
  for (const table of tables) {
    const source = sources.find((candidate) => table.startsWith(`${candidate.id}.`))
    if (!source) continue
    const stream = source.tables.find((candidate) => candidate.name === table)?.stream ?? null
    if (stream === null) continue
    const key = `${source.id}.${stream}`
    if (streams.has(key)) continue
    const health = source.streamHealth.find((entry) => entry.stream === stream) ?? null
    const lastSucceededAt = source.tables.find((candidate) => candidate.stream === stream)?.updatedAt ?? null
    streams.set(key, { source, stream, health, lastSucceededAt })
  }
  return [...streams.values()]
}

function asOfOf(streams: UpstreamStream[]) {
  const times = streams.flatMap((stream) => (stream.lastSucceededAt === null ? [] : [stream.lastSucceededAt]))
  return times.sort()[0] ?? null
}

const HEALTH_SAYS: Record<string, string> = {
  new: 'has never synced successfully, so its tables may be empty or incomplete',
  behind: 'is behind: its syncs have failed since its last success',
  needs_you: 'needs someone to fix it in Etlo before it syncs again',
  off: 'is turned off, so it no longer syncs',
}

const FAILURE_SAYS: Record<string, string> = {
  sign_in: 'the source needs signing in again',
  repair: 'the stream needs repair',
}

function streamMessage(upstream: UpstreamStream, health: StreamHealth, error: string | undefined) {
  const schedule = scheduleOf(upstream.source)
  const why = health.failure ? ` (${FAILURE_SAYS[health.failure] ?? health.failure})` : ''
  const since = upstream.lastSucceededAt
    ? `last synced successfully ${upstream.lastSucceededAt}`
    : 'never synced successfully'
  const scheduled = schedule ? `, scheduled ${schedule}` : ''
  const failed = error ? ` Error: ${error}` : ''
  return `Stream ${upstream.stream} of source ${upstream.source.id} ${HEALTH_SAYS[health.health]}${why}; ${since}${scheduled}.${failed}`
}

function streamWarning(upstream: UpstreamStream): TrustWarning | null {
  const { source, stream, health, lastSucceededAt } = upstream
  if (health === null || health.health === 'fresh') return null
  const error = health.error === undefined ? undefined : shortError(health.error)
  return {
    kind: 'stream',
    source: source.id,
    stream,
    health: health.health,
    lastSucceededAt,
    schedule: scheduleOf(source),
    ...(health.failure ? { failure: health.failure } : {}),
    ...(error === undefined ? {} : { error }),
    message: streamMessage(upstream, health, error),
  }
}

function overdueWarning(upstream: UpstreamStream, now: Date): TrustWarning | null {
  const { source, stream, health, lastSucceededAt } = upstream
  const schedule = scheduleOf(source)
  const minutes = source.schedule?.everyMinutes
  if (health?.health !== 'fresh' || source.syncing || lastSucceededAt === null) return null
  if (schedule === null || minutes === undefined) return null
  const dueBy = Date.parse(lastSucceededAt) + OVERDUE_AFTER_SCHEDULES * minutes * 60_000
  if (dueBy > now.getTime()) return null
  const paused = source.schedulePaused ? ' Its schedule is paused after repeated stalled syncs.' : ''
  return {
    kind: 'overdue',
    source: source.id,
    stream,
    lastSucceededAt,
    schedule,
    schedulePaused: source.schedulePaused,
    message: `Stream ${stream} of source ${source.id} is overdue: it is scheduled ${schedule} but last synced successfully ${lastSucceededAt}.${paused}`,
  }
}

function syncingWarnings(streams: UpstreamStream[]): TrustWarning[] {
  const syncing = [...new Set(streams.map((stream) => stream.source))].filter((source) => source.syncing)
  return syncing.map((source) => ({
    kind: 'syncing' as const,
    source: source.id,
    since: source.progress?.startedAt ?? null,
    message: `Source ${source.id} is syncing now${source.progress ? ` (since ${source.progress.startedAt})` : ''}; its tables may change or be part-way through an update.`,
  }))
}

function modelWarnings(models: UpstreamReads['models'], statuses: ModelStatus[]): TrustWarning[] {
  return models.flatMap(({ name, tableChangedAt }) => {
    const status = statuses.find((candidate) => candidate.name === name)
    if (!status?.error) return []
    const error = shortError(status.error)
    const serves = tableChangedAt
      ? `so it still serves its previous table, last changed ${tableChangedAt}, and numbers read through it may be stale`
      : 'and it has no table yet'
    return [
      {
        kind: 'model' as const,
        model: name,
        failedAt: status.builtAt,
        servesTableChangedAt: tableChangedAt,
        error,
        message: `Model ${name} failed its last build${status.builtAt ? ` at ${status.builtAt}` : ''}, ${serves}. Error: ${error}`,
      },
    ]
  })
}

function modelCheckWarnings(
  models: UpstreamReads['models'],
  statuses: ModelStatus[],
  details: readonly ModelChecksDetail[],
): TrustWarning[] {
  const detailByModel = new Map(details.map((detail) => [detail.model, detail]))
  return models.flatMap(({ name }) => {
    const status = statuses.find((candidate) => candidate.name === name)
    if (!status || status.error || status.checkStatus !== 'warning') return []
    const detail = detailByModel.get(name)
    const failedChecks = (detail?.checks ?? [])
      .filter((check) => check.status !== 'passed')
      .map((check) => check.id)
    const listed = failedChecks.length > 0 ? `: ${failedChecks.join(', ')}` : ''
    return [
      {
        kind: 'model_checks' as const,
        model: name,
        failedChecks,
        message: `Model ${name} published with warning model check failure(s)${listed}.`,
      },
    ]
  })
}

function misfitWarnings(upstream: UpstreamReads, misfits: TableColumnMisfits[]): TrustWarning[] {
  const traced = new Map(
    upstream.columns.map((column) => [`${column.table}.${column.column}`, column.traced]),
  )
  const byTable = new Map<string, TableColumnMisfits[]>()
  for (const misfit of misfits) byTable.set(misfit.table, [...(byTable.get(misfit.table) ?? []), misfit])
  return [...byTable].map(([table, columns]) => {
    const allTraced = columns.every((column) => traced.get(`${table}.${column.column}`) === true)
    const listed = columns.map((column) => `${column.column} (${column.misfitRows} rows)`).join(', ')
    const untraced = allTraced
      ? ''
      : ` Which columns feed this result could not all be traced (${upstream.untracedReasons.join('; ')}), so every column of ${table} with misfits is listed.`
    return {
      kind: 'misfits' as const,
      table,
      columns: Object.fromEntries(columns.map((column) => [column.column, column.misfitRows])),
      traced: allTraced,
      message: `${table} has values that didn't fit their column's type and read as NULL in ${listed}; sums, counts and filters over them leave those rows out.${untraced}`,
    }
  })
}

export async function trustOf(
  engine: Engine,
  principal: Principal,
  upstream: UpstreamReads,
  now: Date,
): Promise<Trust> {
  const sourceIds = [
    ...new Set(
      upstream.sourceTables
        .map((table) => {
          const dot = table.indexOf('.')
          return dot > 0 ? table.slice(0, dot) : ''
        })
        .filter((id) => id !== ''),
    ),
  ]
  const [timezone, sources, statuses, misfits] = await Promise.all([
    engine.projectTimezone(principal),
    sourceIds.length > 0 ? engine.sourceStatusesFor(principal, sourceIds) : Promise.resolve([]),
    engine.modelStatuses(principal),
    engine.misfitCounts(principal, upstream.columns),
  ])
  const warningModelNames = upstream.models
    .filter(({ name }) => {
      const status = statuses.find((candidate) => candidate.name === name)
      return status !== undefined && !status.error && status.checkStatus === 'warning'
    })
    .map(({ name }) => name)
  const checkDetails =
    warningModelNames.length > 0
      ? await Promise.all(warningModelNames.map((name) => engine.modelChecks(principal, name)))
      : []
  const streams = upstreamStreams(sources, upstream.sourceTables)
  const warnings = [
    ...streams.flatMap((stream) => streamWarning(stream) ?? overdueWarning(stream, now) ?? []),
    ...syncingWarnings(streams),
    ...modelWarnings(upstream.models, statuses),
    ...modelCheckWarnings(upstream.models, statuses, checkDetails),
    ...misfitWarnings(upstream, misfits),
  ]
  return {
    timezone: timezone.timezone,
    asOf: asOfOf(streams),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
