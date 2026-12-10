import { ResponseSkipped, type ColumnType, type ConnectorContext, type Partition } from '../connector.ts'
import { misfit, MISFITS_FIELD, type Misfit } from '../misfits.ts'
import { truthy } from './expressions.ts'
import {
  coerce,
  coerceFailure,
  columnarRecords,
  columnSource,
  fieldPathList,
  isPartitionValue,
  pageItems,
  topField,
} from './page-records.ts'
import type { PageRequest } from './page-sequence.ts'
import { partitionLabel } from './partitions.ts'
import { readFirst, readPath, setPath } from './paths.ts'
import type { BuiltRequest, RecordAt, RecordsPage, RecordWindow } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import type { SchemaDrift } from './schema-drift.ts'
import { recordsRead, type Lookup, type StreamSpec } from './spec.ts'

export type LookupChoice = 'all' | 'children' | 'none'

export type BatchFetch = (
  stream: StreamSpec,
  label: string,
  built: BuiltRequest,
  method: 'GET' | 'POST',
) => Promise<{ json: unknown }>

export interface MappingOptions {
  window: RecordWindow | undefined
  lookups: Lookup[]
  drift: SchemaDrift | undefined
  stats?: { lookupBatches: number }
}

export class RecordMapper {
  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly fetchBatch: BatchFetch,
  ) {}

  async raw(stream: StreamSpec, label: string, page: RecordsPage) {
    const read = recordsRead(stream)
    if (read.kind === 'hook') {
      const item = page.item ?? this.tables.itemOf(stream.name)
      return this.tables.templates.records(read.expression, `streams.${stream.name}.records`, this.ctx, {
        ...page,
        ...(item !== undefined ? { item } : {}),
      })
    }
    const items = pageItems(label, stream, page.response.json)
    if (read.kind === 'path') return items
    return columnarRecords(`${label}: columnar`, read.columnar, page.response.json, items)
  }

  lookupsFor(stream: StreamSpec, choice: LookupChoice) {
    if (choice === 'none') return []
    if (choice === 'all') return stream.lookups
    const read = (this.tables.parentPaths.get(stream.name) ?? []).map(topField)
    return stream.lookups.filter((lookup) => read.includes(lookup.field))
  }

  async mapped(stream: StreamSpec, page: unknown[], partition: Partition, options: MappingOptions) {
    const { window, lookups, drift, stats } = options
    const items = await this.filterRecords(stream, page, partition, window)
    if (lookups.length > 0) await this.addLookups(stream, lookups, partition, items, stats)
    const { mappedFields, fieldPaths } = this.tables
    const mapped = mappedFields.get(stream.name)
    if (mapped) this.ctx.inspect?.(stream.name, items, mapped, fieldPaths.get(stream.name))
    const computedEntries = Object.entries(stream.computed)
    const declared = this.tables.columnsByStream.get(stream.name) ?? {}
    const columnPlans = buildColumnPlans(stream, declared, partition)
    const label = partitionLabel(stream, partition)
    const records: Record<string, unknown>[] = []
    for (const item of items) {
      const computed =
        computedEntries.length > 0
          ? await this.computedColumns(stream, computedEntries, { partition, record: item, window })
          : EMPTY_COMPUTED
      records.push(this.mapRecord(stream, item, partition, computed, drift, declared, columnPlans, label))
    }
    return { items, records, schema: drift?.takeSchema() ?? null }
  }

  private async filterRecords(
    stream: StreamSpec,
    items: unknown[],
    partition: Partition,
    window: RecordWindow | undefined,
  ) {
    const filter = stream.filter
    if (filter === undefined) return items
    const kept: unknown[] = []
    const { templates } = this.tables
    const item = this.tables.itemOf(stream.name)
    for (const record of items) {
      const input = templates.recordInput(this.ctx, { partition, record, window, item })
      const verdict = await templates.compute(filter, `streams.${stream.name}.filter`, input)
      if (truthy(verdict)) kept.push(record)
    }
    return kept
  }

  private async computedColumns(stream: StreamSpec, entries: [string, string][], at: RecordAt) {
    const values: Record<string, unknown> = {}
    const { templates } = this.tables
    const item = at.item ?? this.tables.itemOf(stream.name)
    const input = templates.recordInput(this.ctx, { ...at, item })
    for (const [column, text] of entries) {
      values[column] = await templates.compute(text, `streams.${stream.name}.computed.${column}`, input)
    }
    return values
  }

  private mapRecord(
    stream: StreamSpec,
    raw: unknown,
    partition: Partition,
    computed: Record<string, unknown>,
    drift: SchemaDrift | undefined,
    declared: Record<string, ColumnType>,
    columnPlans: readonly ColumnReadPlan[],
    label: string,
  ) {
    const extra = drift ? drift.unknownFields(raw, label) : {}
    const { record, unfit } = mapPlannedColumns(columnPlans, raw, computed, drift, extra, label)
    if (drift?.evolves) {
      const dynamic = this.dynamicEntries(stream, raw, partition, computed, declared, extra)
      drift.evolveFields(dynamic, record)
    }
    if (drift) Object.assign(record, drift.extraColumn(extra))
    if (unfit !== undefined) record[MISFITS_FIELD] = unfit
    return record
  }

  private dynamicEntries(
    stream: StreamSpec,
    raw: unknown,
    partition: Partition,
    computed: Record<string, unknown>,
    declared: Record<string, ColumnType>,
    unknown: Record<string, unknown>,
  ) {
    const entries: [string, unknown][] = []
    for (const [field, value] of Object.entries(unknown)) {
      if (!Object.hasOwn(declared, field)) entries.push([field, value])
    }
    for (const column of Object.keys(stream.fields)) {
      if (!Object.hasOwn(declared, column)) {
        entries.push([column, columnSource(stream, column, raw, partition, computed)])
      }
    }
    for (const [column, value] of Object.entries(computed)) {
      if (!Object.hasOwn(declared, column)) entries.push([column, value])
    }
    return Object.fromEntries(entries)
  }

  private async addLookups(
    stream: StreamSpec,
    lookups: Lookup[],
    partition: Partition,
    records: unknown[],
    stats?: { lookupBatches: number },
  ) {
    for (const lookup of lookups) {
      const label = `${partitionLabel(stream, partition)}: lookups.${lookup.field}`
      const byId = recordsById(records, lookup.ids)
      for (const owners of byId.values()) {
        for (const record of owners) record[lookup.field] = []
      }
      const ids = [...byId.keys()]
      for (let at = 0; at < ids.length; at += lookup.batchSize) {
        const batch = ids.slice(at, at + lookup.batchSize)
        const built = await this.lookupRequest(stream, lookup, partition, batch)
        if (stats) stats.lookupBatches++
        const method = lookup.in === 'body' ? 'POST' : 'GET'
        let response: { json: unknown }
        try {
          response = await this.fetchBatch(stream, label, built, method)
        } catch (error) {
          if (!(error instanceof ResponseSkipped)) throw error
          throw new Error(
            `${label}: ${error.message}. A lookup can't be skipped without storing records that are missing it, so the ` +
              'sync fails instead; try again later, or change the response rule.',
            { cause: error },
          )
        }
        const results = readPath(response.json, lookup.records)
        if (!Array.isArray(results)) {
          throw new Error(
            `${label}: records path "${lookup.records}" did not point to an array. ` +
              "Point the lookup's records at the list of looked-up items in its response.",
          )
        }
        for (const result of results) addResult(lookup, byId, result)
      }
    }
  }

  private async lookupRequest(
    stream: StreamSpec,
    lookup: Lookup,
    partition: Partition,
    ids: string[],
  ): Promise<BuiltRequest> {
    const path = { text: lookup.path, at: `streams.${stream.name}.lookups.${lookup.field}.path` }
    const { url, headers, body } = await this.tables.requests.base(
      this.ctx,
      stream,
      path,
      partition,
      lookup.in === 'body' ? {} : undefined,
      this.tables.scopeOf(stream.name),
    )
    const request: PageRequest = { url, body }
    const item = lookup.item
    const items = item === undefined ? ids : ids.map((id) => ({ [item]: id }))
    if (body) setPath(body, lookup.param, items)
    else url.searchParams.set(lookup.param, ids.join(','))
    return { request, headers }
  }
}

const EMPTY_COMPUTED: Record<string, unknown> = {}

type ColumnReadPlan =
  | { kind: 'partition'; column: string; type: ColumnType; value: unknown }
  | { kind: 'direct'; column: string; type: ColumnType; key: string }
  | { kind: 'paths'; column: string; type: ColumnType; paths: readonly string[] }

function buildColumnPlans(
  stream: StreamSpec,
  declared: Record<string, ColumnType>,
  partition: Partition,
): ColumnReadPlan[] {
  const plans: ColumnReadPlan[] = []
  for (const [column, type] of Object.entries(declared)) {
    if (Object.hasOwn(partition, column)) {
      plans.push({ kind: 'partition', column, type, value: partition[column] })
      continue
    }
    const paths = fieldPathList(stream.fields, column)
    const first = paths[0]
    if (
      paths.length === 1 &&
      first !== undefined &&
      first.length > 0 &&
      !first.includes('.') &&
      !first.includes('[')
    ) {
      plans.push({ kind: 'direct', column, type, key: first })
    } else {
      plans.push({ kind: 'paths', column, type, paths })
    }
  }
  return plans
}

function readColumnPlan(
  plan: ColumnReadPlan,
  raw: unknown,
  rawObj: Record<string, unknown> | null,
  computed: Record<string, unknown>,
): unknown {
  if (plan.kind === 'partition') return plan.value
  if (computed !== EMPTY_COMPUTED && Object.hasOwn(computed, plan.column)) return computed[plan.column]
  if (plan.kind === 'direct') {
    return rawObj !== null && Object.hasOwn(rawObj, plan.key) ? rawObj[plan.key] : undefined
  }
  return readFirst(raw, plan.paths)
}

function mapPlannedColumns(
  columnPlans: readonly ColumnReadPlan[],
  raw: unknown,
  computed: Record<string, unknown>,
  drift: SchemaDrift | undefined,
  extra: Record<string, unknown>,
  label: string,
): { record: Record<string, unknown>; unfit: Misfit[] | undefined } {
  const record: Record<string, unknown> = {}
  let unfit: Misfit[] | undefined
  const rawObj = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  for (const plan of columnPlans) {
    const source = readColumnPlan(plan, raw, rawObj, computed)
    const value = coerce(source, plan.type)
    if (value === undefined) {
      drift?.driftedValue(plan.column, plan.type, source, label)
      extra[plan.column] = source
      unfit ??= []
      unfit.push(misfit(plan.column, source, coerceFailure(plan.type)))
    }
    record[plan.column] = value === undefined ? null : value
  }
  return { record, unfit }
}

function recordsById(records: unknown[], path: string) {
  const byId = new Map<string, Record<string, unknown>[]>()
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    const id = readPath(record, path)
    if (!isPartitionValue(id)) continue
    const key = String(id)
    const list = byId.get(key)
    if (list) list.push(record as Record<string, unknown>)
    else byId.set(key, [record as Record<string, unknown>])
  }
  return byId
}

function addResult(lookup: Lookup, byId: Map<string, Record<string, unknown>[]>, result: unknown) {
  const owner = readPath(result, lookup.match)
  const owners = isPartitionValue(owner) ? byId.get(String(owner)) : undefined
  if (!owners) return
  const value = lookup.value === undefined ? result : readPath(result, lookup.value)
  const values = Array.isArray(value) ? value : [value]
  const added = values.filter((item) => item !== undefined && item !== null)
  for (const record of owners) (record[lookup.field] as unknown[]).push(...added)
}
