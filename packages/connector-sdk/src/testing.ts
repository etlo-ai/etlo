import { wireBatchToRecords } from './columnar-records.ts'
import {
  errorMessage,
  HttpError,
  redact,
  type ColumnType,
  type Connector,
  type ConnectorContext,
  type JsonSchemaProperty,
  type OptionList,
  type PartitionReport,
  type RequestLimits,
  type SchemaEvolution,
  type StreamSchema,
} from './connector.ts'
import { inferSchema } from './column-type.ts'
import { columnName, normalizeStreams, type StreamLayout } from './normalize.ts'
import { hasPath } from './declarative/paths.ts'
import { localSession, type CallContext, type SessionCalls, type SessionLimits } from './session.ts'

interface TestRequest {
  method: string
  url: string
  status: number | null
  ms: number
}

export interface StreamTestResult {
  stream: string
  syncMode: 'snapshot' | 'incremental'
  pages: number
  records: number
  complete: boolean
  sample: Record<string, unknown>[]
  warnings: string[]
  error: string | null
  unmappedFields: string[]
  emptyFields: string[]
  inferredSchema: JsonSchemaProperty | null
  partitions: (PartitionReport & { note: string }) | null
  parentPartitions: (PartitionReport & { stream: string; note: string })[]
  tables: Record<string, string[]>
  discoveredColumns: Record<string, ColumnType>
  evolvedColumns: Record<string, ColumnType>
}

interface PickerTestResult {
  field: string
  options: OptionList['options']
  error: string | null
}

interface AccountTestResult {
  label: string | null
  error: string | null
}

export interface ConnectorTestResult {
  ok: boolean
  account: AccountTestResult | null
  pickers: PickerTestResult[]
  discoveredStreams: number
  streams: StreamTestResult[]
  requests: TestRequest[]
  testedAt: string
}

function landingTables(layout: StreamLayout) {
  const tables: Record<string, string[]> = { [layout.table.name]: Object.keys(layout.table.columns) }
  for (const child of layout.children) tables[child.name] = Object.keys(child.columns)
  return tables
}

function discoveredColumnsOf(stream: StreamSchema, layout: StreamLayout): Record<string, ColumnType> {
  const sources = stream.sourceNames?.columnSources
  if (!sources) return {}
  const entries: [string, ColumnType][] = []
  for (const column of Object.keys(sources)) {
    const type = layout.table.columns[column] ?? stream.columns[column]
    if (type !== undefined) entries.push([column, type])
  }
  return Object.fromEntries(entries)
}

function applySchemaEvolution(result: StreamTestResult, tableName: string, changes: SchemaEvolution) {
  const tableColumns = result.tables[tableName]
  for (const [column, type] of Object.entries(changes.addColumns ?? {})) {
    result.evolvedColumns[column] = type
    if (tableColumns && !tableColumns.includes(column)) tableColumns.push(column)
  }
  for (const [column, to] of Object.entries(changes.widenColumns ?? {})) {
    const from = result.evolvedColumns[column]
    result.evolvedColumns[column] = to
    result.warnings.push(
      from
        ? `Evolved column "${column}" widened from ${from} to ${to}.`
        : `Evolved column "${column}" widened to ${to}.`,
    )
  }
}

function missingDynamicColumnError(stream: StreamSchema, result: StreamTestResult): string | null {
  if (!stream.evolvesColumns || result.error || result.records === 0) return null
  const known = new Set([...Object.keys(stream.columns), ...Object.keys(result.evolvedColumns)])
  const hasColumn = (name: string) => known.has(name) || known.has(columnName(name))
  const available = [...known].slice(0, 20).join(', ')
  const listed = available ? ` (columns: ${available})` : ''
  for (const key of stream.primaryKey) {
    if (!hasColumn(key)) {
      return `Primary key "${key}" was not found in the declared or evolved columns${listed}. Check primaryKey, fields, or the API response.`
    }
  }
  if (stream.syncMode === 'incremental' && stream.cursorField && !hasColumn(stream.cursorField)) {
    return `Incremental cursorField "${stream.cursorField}" was not found in the declared or evolved columns${listed}. Check incremental.cursorField, fields, or the API response.`
  }
  return null
}

const SAMPLE_SIZE = 3
const KEEP_RECORDS = 500
const TEST_PAGES = 3
const TEST_PARTITIONS = 3
const REQUESTS_PER_PAGE = 3

const TEST_REQUEST_LIMITS: RequestLimits = {
  retries: 1,
  timeoutMs: 25_000,
  maxRetryAfterMs: 10_000,
  run: 'a connector test',
}

function apiUnavailable(error: unknown) {
  if (error instanceof HttpError) return error.unavailable
  return error instanceof Error && error.name === 'TimeoutError'
}

function noRecordsWarning(budgetSpent: boolean, requestCount: number) {
  if (!budgetSpent) return 'No records came back. Check the records path, query parameters and credentials.'
  return (
    `No records in the ${requestCount} requests the test makes before it stops; a sync reads on. A stream read ` +
    'in windows (step) may have empty windows from its start before the first record.'
  )
}

function partitionNote({ from, read, total }: PartitionReport) {
  const of = total === null ? `the first ${read.length}` : `${read.length} of ${total.toLocaleString()}`
  return `Tested ${of} partition${read.length === 1 ? '' : 's'} from ${from}; a sync reads all of them.`
}

export function testLimits(maxPages = TEST_PAGES): SessionLimits {
  return {
    requestLimits: TEST_REQUEST_LIMITS,
    test: { partitions: TEST_PARTITIONS, requestsPerPartition: maxPages * REQUESTS_PER_PAGE },
  }
}

interface TestOptions {
  maxPages?: number
  progress?: (line: string) => void
  pickers?: string[]
  account?: boolean
}

export function testConnector(connector: Connector, ctx: ConnectorContext, options: TestOptions = {}) {
  const limits = testLimits(options.maxPages)
  if (ctx.requestLimits) limits.requestLimits = ctx.requestLimits
  const session = localSession(connector, {
    config: ctx.config,
    secrets: ctx.secrets,
    limits,
    fetch: () => ctx.fetch,
    dial: () => ctx.dial,
  })
  return testSession(session, ctx, options)
}

async function testAccount(session: Pick<SessionCalls, 'account'>, ctx: CallContext) {
  try {
    const account = await session.account(ctx)
    return { label: account.label, error: null }
  } catch (error) {
    return { label: null, error: redact(errorMessage(error), ctx.secrets) }
  }
}

async function testPicker(session: Pick<SessionCalls, 'options'>, ctx: CallContext, field: string) {
  try {
    const list = await session.options(ctx, { field, limit: SAMPLE_SIZE })
    return { field, options: list.options, error: null }
  } catch (error) {
    return { field, options: [], error: redact(errorMessage(error), ctx.secrets) }
  }
}

export async function testSession(
  session: Pick<SessionCalls, 'discover' | 'read' | 'options' | 'account'>,
  ctx: CallContext,
  { maxPages = TEST_PAGES, progress, pickers = [], account = false }: TestOptions = {},
): Promise<ConnectorTestResult> {
  const requests: TestRequest[] = []
  const logs: string[] = []
  const raw = new Map<
    string,
    { records: unknown[]; mapped: string[]; paths?: Record<string, readonly string[]> }
  >()
  const partitions = new Map<string, PartitionReport>()
  let discovered: Awaited<ReturnType<Connector['discover']>> | undefined
  let reading: StreamTestResult | null = null
  const pageBudget = (stream: string) => maxPages * Math.max(1, partitions.get(stream)?.read.length ?? 1)
  let budgetSpent = false
  const hidden = (stream: string) => discovered !== undefined && !discovered.some((s) => s.name === stream)
  const report = (stream: string, info: PartitionReport) => {
    if (reading && hidden(stream)) {
      reading.parentPartitions.push({ stream, ...info, note: partitionNote(info) })
    } else {
      partitions.set(stream, info)
    }
  }
  const testCtx: CallContext = {
    ...ctx,
    partitionsRead: report,
    requestBudgetSpent: () => {
      budgetSpent = true
    },
    inspect: (stream, records, mapped, paths) => {
      const seen = raw.get(stream) ?? { records: [], mapped, paths }
      seen.records.push(...records.slice(0, KEEP_RECORDS - seen.records.length))
      raw.set(stream, seen)
      ctx.inspect?.(stream, records, mapped, paths)
    },
    log: (message) => {
      logs.push(message)
      ctx.log(message)
      progress?.(redact(message, ctx.secrets))
    },
    trace: (event) => {
      if (event.type === 'request') {
        const { method, url, status, ms } = event
        requests.push({ method, url: redact(url, ctx.secrets), status, ms })
      }
      ctx.trace?.(event)
    },
  }

  const streams: StreamTestResult[] = []
  try {
    discovered = await session.discover(testCtx, { landed: [] })
  } catch (error) {
    return {
      ok: false,
      account: null,
      pickers: [],
      discoveredStreams: 0,
      streams: [
        {
          stream: '(discover)',
          syncMode: 'snapshot',
          pages: 0,
          records: 0,
          complete: false,
          sample: [],
          warnings: [],
          error: redact(errorMessage(error), ctx.secrets),
          unmappedFields: [],
          emptyFields: [],
          inferredSchema: null,
          partitions: null,
          parentPartitions: [],
          tables: {},
          discoveredColumns: {},
          evolvedColumns: {},
        },
      ],
      requests,
      testedAt: new Date().toISOString(),
    }
  }

  let accountResult: AccountTestResult | null = null
  if (account) {
    progress?.('Reading the account')
    accountResult = await testAccount(session, testCtx)
  }
  const pickerResults: PickerTestResult[] = []
  for (const field of pickers) {
    progress?.(`Loading the options of ${field}`)
    const loaded = await testPicker(session, testCtx, field)
    pickerResults.push(loaded)
  }

  const planned = normalizeStreams(discovered)
  let downIn: string | null = null
  let stoppedIn: string | null = null
  for (const { stream, layout } of planned) {
    const result: StreamTestResult = {
      stream: stream.name,
      syncMode: stream.syncMode,
      pages: 0,
      records: 0,
      complete: false,
      sample: [],
      warnings: [],
      error: null,
      unmappedFields: [],
      emptyFields: [],
      inferredSchema: null,
      partitions: null,
      parentPartitions: [],
      tables: landingTables(layout),
      discoveredColumns: discoveredColumnsOf(stream, layout),
      evolvedColumns: {},
    }
    if (stoppedIn) {
      result.error = `Not tested: the test stopped while reading ${stoppedIn} (see its error).`
      streams.push(result)
      continue
    }
    if (downIn) {
      result.error = `Not tested: the API was down while testing ${downIn} (see its error). Test again once it responds.`
      streams.push(result)
      continue
    }
    progress?.(`Reading ${stream.name}`)
    reading = result
    budgetSpent = false
    const kept: Record<string, unknown>[] = []
    const keys = new Set<string>()
    let duplicates = 0
    let duplicateExample: unknown[] | null = null
    const pages: string[] = []
    let repeatedPage: { page: number; of: number } | null = null
    let checkpointed = false
    const requestsBefore = requests.length
    logs.length = 0

    try {
      const iterator = session.read(testCtx, { stream, state: undefined })[Symbol.asyncIterator]()
      for (;;) {
        const next = await iterator.next()
        if (next.done) {
          result.complete = true
          break
        }
        const message = next.value
        if (message.type === 'checkpoint') {
          checkpointed = true
          continue
        }
        if (message.type === 'schema') {
          applySchemaEvolution(result, layout.table.name, message)
          continue
        }
        if (message.type === 'skipped' || message.type === 'partitions') continue
        const pageRecords = message.type === 'columns' ? wireBatchToRecords(message.batch) : message.records
        if (pageRecords.length === 0) continue
        if (result.pages >= pageBudget(stream.name)) {
          await iterator.return?.()
          break
        }
        result.pages++
        result.records += pageRecords.length
        const page = JSON.stringify(pageRecords, (_key, val: unknown) =>
          typeof val === 'bigint' ? `${val}n` : val,
        )
        const earlier = pages.indexOf(page)
        if (earlier >= 0 && !repeatedPage) repeatedPage = { page: result.pages, of: earlier + 1 }
        pages.push(page)
        for (const record of pageRecords) {
          if (stream.primaryKey.length > 0) {
            const values = stream.primaryKey.map((k) => record[k])
            const key = JSON.stringify(values, (_key, val: unknown) =>
              typeof val === 'bigint' ? `${val}n` : val,
            )
            if (keys.has(key)) {
              duplicates++
              duplicateExample ??= values
            }
            keys.add(key)
          }
          if (kept.length < KEEP_RECORDS) kept.push(record)
        }
      }
    } catch (error) {
      if (!budgetSpent || ctx.signal.aborted) {
        result.error = redact(errorMessage(error), ctx.secrets)
        if (ctx.signal.aborted) stoppedIn = stream.name
        else if (apiUnavailable(error)) downIn = stream.name
      }
    }
    reading = null

    result.sample = kept.slice(0, SAMPLE_SIZE)
    result.warnings.push(...new Set(logs.map((log) => redact(log, ctx.secrets))))
    if (!result.error && result.records === 0) {
      result.warnings.push(noRecordsWarning(budgetSpent, requests.length - requestsBefore))
    }
    if (repeatedPage) {
      result.warnings.push(
        `Page ${repeatedPage.page} is identical to page ${repeatedPage.of}: pagination isn't advancing. Check the pagination settings.`,
      )
    } else if (duplicates > 0 && duplicateExample) {
      const example = duplicateExample.length === 1 ? duplicateExample[0] : duplicateExample
      const shown = JSON.stringify(example)
      result.warnings.push(
        `${duplicates} record${duplicates === 1 ? ' reuses' : 's reuse'} a primary key seen earlier (for example ${shown.length > 80 ? `${shown.slice(0, 80)}…` : shown}). ` +
          `The key isn't unique, so these records collapse into one row when syncing. Use a unique key, or for a full-refresh stream with no stable id, leave primaryKey empty.`,
      )
    }
    const tested = partitions.get(stream.name)
    if (tested) result.partitions = { ...tested, note: partitionNote(tested) }
    const seen = raw.get(stream.name)
    if (kept.length > 0) {
      const empty = Object.keys(stream.columns).filter((column) =>
        kept.every((record) => record[column] === null),
      )
      const paths = seen?.paths
      if (paths) {
        const missing = empty.filter((column) => {
          const tried = paths[column]
          if (!tried) return false
          return !seen.records.some((record) => tried.some((path) => hasPath(record, path)))
        })
        result.emptyFields = empty.filter((column) => !missing.includes(column))
        if (missing.length > 0) {
          const named = missing.map((column) => {
            const tried = paths[column] ?? [column]
            const renamed = tried.length > 1 || tried[0] !== column
            return renamed ? `${column} (from ${tried.join(' or ')})` : column
          })
          result.warnings.push(`Not in the API's response: ${named.join(', ')}. Check the field paths.`)
        }
      } else if (empty.length > 0) {
        result.warnings.push(
          `Empty in all ${kept.length} records: ${empty.join(', ')}. If that's unexpected, check the field paths.`,
        )
      }
    }
    if (seen && seen.records.length > 0) {
      result.inferredSchema = inferSchema(seen.records)
      const fields = Object.keys(result.inferredSchema.properties ?? {})
      result.unmappedFields = fields.filter(
        (field) =>
          !seen.mapped.includes(field) &&
          !(stream.evolvesColumns && Object.hasOwn(result.evolvedColumns, columnName(field))),
      )
    }
    const missingDynamic = missingDynamicColumnError(stream, result)
    if (missingDynamic) result.error = missingDynamic
    if (
      stream.syncMode === 'incremental' &&
      result.complete &&
      result.records > 0 &&
      !checkpointed &&
      !result.error
    ) {
      result.warnings.push(
        'Incremental stream ended without a cursor: is the cursor field present in the records?',
      )
    }
    streams.push(result)
  }

  const loaded = !accountResult?.error && pickerResults.every((p) => !p.error)
  const read = streams.every((s) => !s.error) && streams.some((s) => s.records > 0)
  return {
    ok: loaded && read,
    account: accountResult,
    pickers: pickerResults,
    discoveredStreams: discovered.length,
    streams,
    requests,
    testedAt: new Date().toISOString(),
  }
}
