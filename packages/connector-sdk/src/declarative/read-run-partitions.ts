import {
  errorMessage,
  ParentFailed,
  StreamSkipped,
  type ConnectorContext,
  type FieldOption,
  type ParentFailure,
  type Partition,
  type ReadMessage,
} from '../connector.ts'
import { isPartitionValue } from './page-records.ts'
import {
  isAllOptions,
  listValues,
  partitionKey,
  partitionParts,
  PartitionLimitError,
  type PartitionPart,
} from './partitions.ts'
import { readPath } from './paths.ts'
import {
  labelOr,
  logSkip,
  skipLabel,
  type LoadedOptions,
  type ParentCoverage,
  type ParentView,
  type ResolvedPartitions,
  type RowCapture,
} from './read-run-helpers.ts'
import type { PageReader } from './read-run-pages.ts'
import type { LookupChoice } from './record-mapper.ts'
import type { RecordAt } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import {
  DEFAULT_MAX_PARTITIONS,
  PARTITION_LIMIT,
  type FieldOptionsSpec,
  type PartitionSpec,
  type StreamSpec,
} from './spec.ts'
import type { CheckpointState } from './stream-state.ts'

interface ParentRow {
  partition: Partition
  values: Record<string, unknown>
}

interface ParentRows extends ParentCoverage {
  rows: ParentRow[]
}

interface OptionTemplates {
  stream: string
  value: string
  label?: string
}

interface FoundPartitions extends ParentCoverage {
  found: Partition[]
}

interface ListingRead {
  lookups: LookupChoice
  add: (records: unknown[], partition: Partition) => number | Promise<number>
  enough?: number
  tooMany: string
}

type ReadParentStream = (
  stream: StreamSpec,
  state: unknown,
  parentView: ParentView,
) => AsyncGenerator<ReadMessage>

const uniquePartitions = (found: Partition[]) => [...new Map(found.map((p) => [partitionKey(p), p])).values()]

function combinations(sets: Partition[][]): Partition[] {
  let combined: Partition[] = [{}]
  for (const set of sets) {
    combined = combined.flatMap((outer) => set.map((inner) => ({ ...outer, ...inner })))
  }
  return combined
}

function partitionsFrom(partition: PartitionSpec): string {
  if (partition.type === 'list' && !partition.config) return 'its fixed values'
  if (partition.type === 'union') return partition.from.map(sourceFrom).join(' and ')
  if (partition.type === 'product') return partition.of.map(sourceFrom).join(' × ')
  return sourceFrom(partition)
}

function sourceFrom(source: { type: 'parent'; stream: string } | { type: 'list'; config?: string }) {
  if (source.type === 'parent') return `parent stream "${source.stream}"`
  return source.config ? `config.${source.config}` : 'fixed values'
}

export class PartitionResolver {
  private readonly parentRowsByStream = new Map<string, Promise<ParentRows>>()
  private readonly failedParents = new Map<string, { error: unknown }>()
  private readonly optionsByField = new Map<string, Promise<LoadedOptions>>()

  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly pages: PageReader,
    private readonly readParentStream: ReadParentStream,
  ) {}

  parentsFailed(failures: ParentFailure[]) {
    for (const { parent, error } of failures) {
      if (!this.failedParents.has(parent)) this.failedParents.set(parent, { error })
    }
  }

  markParentFailed(streamName: string, error: unknown) {
    this.failedParents.set(streamName, { error })
  }

  async partitionsOf(stream: StreamSpec, state?: CheckpointState): Promise<ResolvedPartitions> {
    if (!stream.partition) return { partitions: [{}], skipped: false }
    return this.resolvePartitions(stream, stream.partition, state)
  }

  async listedPartitions(stream: StreamSpec): Promise<Partition[] | null> {
    if (!stream.partition) return null
    const sets: Partition[][] = []
    for (const part of partitionParts(stream.partition)) {
      const set = await this.listedPart(stream, part)
      if (set?.length === 0) return null
      if (set) sets.push(uniquePartitions(set))
    }
    return sets.length > 0 ? combinations(sets) : null
  }

  captureRows(stream: StreamSpec, state: CheckpointState): RowCapture | null {
    const incremental = stream.incremental
    const bounded = incremental !== undefined && (state.hasCursor() || incremental.start !== undefined)
    if (!this.tables.parentPaths.has(stream.name) || bounded) return null
    const cache = this.parentRowsByStream
    if (cache.has(stream.name)) return null
    const collector = this.rowCollector(stream)
    return {
      add: (records: unknown[], partition: Partition) => collector.add(records, partition),
      done: (skipped: boolean) => {
        if (collector.rows.size <= PARTITION_LIMIT) {
          const rows = [...collector.rows.values()]
          cache.set(stream.name, Promise.resolve({ rows, complete: true, skipped }))
        }
      },
    }
  }

  async readOptions(options: FieldOptionsSpec, limit?: number): Promise<LoadedOptions> {
    const found = new Map<string, FieldOption>()
    for (const { value, label } of options.values ?? []) found.set(value, { value, label: label ?? value })
    const loaded = (coverage: ParentCoverage) => ({
      options: [...found.values()].slice(0, limit),
      ...coverage,
    })
    const stream = options.stream === undefined ? undefined : this.tables.byName.get(options.stream)
    if (!stream || options.value === undefined) return loaded({ complete: true, skipped: false })
    const templateOf = { stream: stream.name, value: options.value, label: options.label }
    const coverage = await this.readListing(stream, {
      lookups: 'all',
      add: async (records, partition) => {
        for (const record of records) {
          const option = await this.recordOption(templateOf, { partition, record })
          if (option && !found.has(option.value)) found.set(option.value, option)
        }
        return found.size
      },
      enough: limit,
      tooMany: `streams.${stream.name}: more than ${PARTITION_LIMIT.toLocaleString()} options, too many to read a partition for each`,
    })
    return loaded(coverage)
  }

  private async resolvePartitions(
    stream: StreamSpec,
    partition: PartitionSpec,
    state?: CheckpointState,
  ): Promise<ResolvedPartitions> {
    const { ctx } = this
    const from = partitionsFrom(partition)
    const parts: FoundPartitions[] = []
    for (const part of partitionParts(partition)) {
      const found = await this.foundPartitions(stream, part, state)
      parts.push(found)
    }
    const distinct = parts.map((part) => uniquePartitions(part.found))
    const count = distinct.reduce((n, set) => n * set.length, 1)
    const max = stream.maxPartitions ?? DEFAULT_MAX_PARTITIONS
    if (count > max) {
      throw new PartitionLimitError(
        `streams.${stream.name}: ${count.toLocaleString()} partitions from ${from}, more than maxPartitions ` +
          `(${max.toLocaleString()}). Narrow down ${from}, or raise the stream's maxPartitions (at most ${PARTITION_LIMIT.toLocaleString()}).`,
      )
    }
    const partitions = combinations(distinct)
    const complete = parts.every((part) => part.complete)
    const skipped = parts.some((part) => part.skipped)
    const parentState = parts.find((part) => part.parentState !== undefined)?.parentState
    if (ctx.partitions) {
      const read = partitions.slice(0, ctx.partitions.limit)
      const total = complete ? partitions.length : null
      ctx.partitions.report(stream.name, { from, read, total })
      return { partitions: read, skipped, parentState }
    }
    if (partitions.length === 0) {
      const changed = partition.type === 'parent' && partition.changedOnly ? ' (no parent changed)' : ''
      ctx.log(`streams.${stream.name}: no partitions from ${from}${changed}, so there is nothing to read`)
    }
    return { partitions, skipped, parentState }
  }

  private async foundPartitions(
    stream: StreamSpec,
    part: PartitionPart,
    state?: CheckpointState,
  ): Promise<FoundPartitions> {
    if (part.type === 'list') {
      const { values, ...coverage } = await this.listSourceValues(stream, part)
      return { ...coverage, found: values.map((value) => ({ [part.name]: value })) }
    }
    if (part.type === 'union') return this.unionPartitions(stream, part)
    const parentRows = part.changedOnly
      ? this.changedParentRows(stream, part.stream, state?.parent)
      : this.rowsOf(stream, part.stream)
    const { rows, ...coverage } = await parentRows
    return { ...coverage, found: this.childPartitions(stream, part.values, rows) }
  }

  private async unionPartitions(
    stream: StreamSpec,
    partition: Extract<NonNullable<StreamSpec['partition']>, { type: 'union' }>,
  ) {
    const found: Partition[] = []
    let complete = true
    let skipped = false
    for (const source of partition.from) {
      if (source.type === 'list') {
        const list = await this.listSourceValues(stream, source)
        complete &&= list.complete
        skipped ||= list.skipped
        for (const value of list.values) found.push({ [partition.name]: value })
        continue
      }
      const rows = await this.rowsOf(stream, source.stream)
      complete &&= rows.complete
      skipped ||= rows.skipped
      for (const child of this.childPartitions(stream, { [partition.name]: source.path }, rows.rows)) {
        const value = child[partition.name]
        if (value !== undefined) found.push({ [partition.name]: value })
      }
    }
    return { found, complete, skipped }
  }

  private childPartitions(stream: StreamSpec, values: Record<string, string>, rows: ParentRow[]) {
    const partitions: Partition[] = []
    let skipped = 0
    for (const row of rows) {
      const partition: Partition = { ...row.partition }
      for (const [name, path] of Object.entries(values)) {
        const value = row.values[path]
        if (isPartitionValue(value)) partition[name] = value
      }
      if (Object.keys(values).every((name) => name in partition)) partitions.push(partition)
      else skipped++
    }
    if (skipped > 0) {
      this.ctx.log(
        `streams.${stream.name}: skipped ${skipped} parent record(s) with no text or number at ${Object.values(values).join(', ')}`,
      )
    }
    return partitions
  }

  private async listSourceValues(
    stream: StreamSpec,
    source: { config?: string; values?: string[] },
  ): Promise<{ values: string[] } & ParentCoverage> {
    const covered = { complete: true, skipped: false }
    if (source.config === undefined) return { values: source.values ?? [], ...covered }
    const field = this.tables.spec.config.find((f) => f.key === source.config)
    const setting = this.ctx.config[source.config]
    if (field?.options && isAllOptions(setting)) {
      const { options, ...coverage } = await this.allOptions(stream, field.key, field.options)
      return { values: options.map((option) => option.value), ...coverage }
    }
    const values = listValues(setting)
    if (values.length === 0 && field?.required) {
      throw new Error(
        `Missing config.${source.config}: streams.${stream.name} reads one partition per value of it, so set it ` +
          "in the source's settings",
      )
    }
    return { values, ...covered }
  }

  private async listedPart(stream: StreamSpec, part: PartitionPart): Promise<Partition[] | null> {
    if (part.type === 'union') return null
    if (part.type === 'list') {
      const { values, complete, skipped } = await this.listSourceValues(stream, part)
      return complete && !skipped ? values.map((value) => ({ [part.name]: value })) : null
    }
    const listed = await this.listedPartitions(this.streamNamed(part.stream))
    if (!listed) return null
    const replaced = new Set(Object.keys(part.values))
    const passed = listed.map((partition) =>
      Object.fromEntries(Object.entries(partition).filter(([name]) => !replaced.has(name))),
    )
    const names = Object.keys(passed[0] ?? {})
    return names.length > 0 ? passed : null
  }

  private streamNamed(name: string) {
    const stream = this.tables.byName.get(name)
    if (stream) return stream
    const names = [...this.tables.byName.keys()].join(', ')
    throw new Error(`The spec has no stream named "${name}": name one of its streams (${names}).`)
  }

  private async rowsOf(stream: StreamSpec, parent: string): Promise<ParentRows> {
    this.skipUnderFailedParent(stream, parent)
    try {
      return await this.parentRows(this.streamNamed(parent))
    } catch (error) {
      throw new ParentFailed(stream.name, parent, error)
    }
  }

  private skipUnderFailedParent(stream: StreamSpec, parent: string) {
    const failed = this.failedParents.get(parent)
    if (failed) throw new ParentFailed(stream.name, parent, failed.error)
  }

  private parentRows(parent: StreamSpec) {
    const cache = this.parentRowsByStream
    let rows = cache.get(parent.name)
    if (!rows) {
      rows = this.readParentRows(parent)
      cache.set(parent.name, rows)
    }
    return rows
  }

  private async readParentRows(parent: StreamSpec): Promise<ParentRows> {
    const collector = this.rowCollector(parent)
    const coverage = await this.readListing(parent, {
      lookups: 'children',
      add: (records, partition) => {
        collector.add(records, partition)
        return collector.rows.size
      },
      enough: this.ctx.partitions?.limit,
      tooMany: `streams.${parent.name}: more than ${PARTITION_LIMIT.toLocaleString()} records, too many to run another stream once for each`,
    })
    return { rows: [...collector.rows.values()], ...coverage }
  }

  private async readListing(stream: StreamSpec, listing: ListingRead): Promise<ParentCoverage> {
    const resolved = await this.partitionsOf(stream)
    let skipped = resolved.skipped
    for (const partition of resolved.partitions) {
      let page: unknown[] = []
      const pages = this.pages.readPages(stream, partition, {
        collect: (records) => (page = records),
        lookups: listing.lookups,
      })
      try {
        for await (const _ of pages) {
          const size = await listing.add(page, partition)
          page = []
          if (listing.enough !== undefined && size >= listing.enough) return { complete: false, skipped }
          if (size > PARTITION_LIMIT) throw new PartitionLimitError(listing.tooMany)
        }
      } catch (error) {
        if (!logSkip(this.ctx, skipLabel(stream, partition, error), error)) throw error
        skipped = true
        if (error instanceof StreamSkipped) break
      }
    }
    return { complete: true, skipped }
  }

  private async changedParentRows(
    stream: StreamSpec,
    parent: string,
    parentState: unknown,
  ): Promise<ParentRows> {
    this.skipUnderFailedParent(stream, parent)
    const parentStream = this.streamNamed(parent)
    const collector = this.rowCollector(parentStream)
    const enough = this.ctx.partitions?.limit
    let state = parentState
    let skipped = false
    const collect = (records: unknown[], partition: Partition) => collector.add(records, partition)
    try {
      for await (const message of this.readParentStream(parentStream, parentState, collect)) {
        if (message.type === 'checkpoint') state = message.state
        if (message.type === 'skipped') skipped = true
        if (enough !== undefined && collector.rows.size >= enough) {
          return { rows: [...collector.rows.values()], complete: false, skipped, parentState }
        }
      }
    } catch (error) {
      throw new ParentFailed(stream.name, parent, error)
    }
    return { rows: [...collector.rows.values()], complete: true, skipped, parentState: state }
  }

  private rowCollector(parent: StreamSpec) {
    const paths = this.tables.parentPaths.get(parent.name) ?? []
    const rows = new Map<string, ParentRow>()
    return {
      rows,
      add(records: unknown[], partition: Partition) {
        for (const record of records) {
          const row = {
            partition,
            values: Object.fromEntries(paths.map((path) => [path, readPath(record, path)])),
          }
          rows.set(JSON.stringify(row), row)
        }
      },
    }
  }

  private async recordOption(template: OptionTemplates, at: RecordAt) {
    const where = `streams.${template.stream}: options`
    const { templates } = this.tables
    const input = templates.recordInput(this.ctx, at)
    const computed = await templates.compute(template.value, `${where}.value`, input)
    if (!isPartitionValue(computed)) return undefined
    const value = String(computed)
    if (template.label === undefined) return { value, label: value }
    const label = await templates.compute(template.label, `${where}.label`, input)
    return { value, label: labelOr(label, value) }
  }

  private syncOptions(key: string, options: FieldOptionsSpec) {
    const cache = this.optionsByField
    let loaded = cache.get(key)
    if (!loaded) {
      loaded = this.readOptions(options, this.ctx.partitions?.limit)
      cache.set(key, loaded)
    }
    return loaded
  }

  private async allOptions(stream: StreamSpec, key: string, options: FieldOptionsSpec) {
    try {
      return await this.syncOptions(key, options)
    } catch (error) {
      const message = `streams.${stream.name}: couldn't list the options of config.${key}: ${errorMessage(error)}`
      throw new Error(message, { cause: error })
    }
  }
}
