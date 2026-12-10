import type { DuckDBConnection } from '@duckdb/node-api'
import type { ColumnType, StreamLayout, TableLayout } from '@etlo/connector-sdk'
import { STAGE_SCHEMA } from '../shared/warehouse-names.ts'
import { ident, literal, qualified, tempQualified } from '../db/sql.ts'
import type { DeleteHandling, WriteMode } from '../shared/types.ts'
import { appendColumnBatches, appendRowsAsChunks, type StageAppender } from './chunk-append.ts'
import type { ColumnBatch } from './column-batch.ts'
import {
  ACTIVE_COLUMN,
  DELETED_COLUMN,
  ERRORS_COLUMN,
  SYNCED_AT_COLUMN,
  VALID_FROM_COLUMN,
  VALID_TO_COLUMN,
  keptColumnType,
  type ChildRows,
  type PartitionColumns,
  type TypedRecord,
} from './destination.ts'
import type { HeldParentKey, Retyped } from './retyping.ts'
import { isColumnType } from './stored-value.ts'

export type TableRole = 'own' | 'child'

export interface LandedStream {
  layout: StreamLayout
  namespace: string
}

export type LiveTypes = ReadonlyMap<string, ReadonlyMap<string, string>>

export const SEQ_COLUMN = '_sync_seq'

const SEQ_BEFORE_THE_READ = -1

export const BOOKKEEPING_COLUMNS = [
  ERRORS_COLUMN,
  SYNCED_AT_COLUMN,
  DELETED_COLUMN,
  VALID_FROM_COLUMN,
  VALID_TO_COLUMN,
  ACTIVE_COLUMN,
]

const OPEN_VERSION =
  `now()::timestamp as ${ident(VALID_FROM_COLUMN)}, null::timestamp as ${ident(VALID_TO_COLUMN)}, ` +
  `true as ${ident(ACTIVE_COLUMN)}`

export interface CarriedRows {
  projection: string
  retyped: Retyped[]
}

const stageName = (source: string, table: string) => `${source}.${table}`
export const seenTablesPrefix = (source: string) => `${source}-seen.`
export const seenName = (source: string, stream: string) => `${seenTablesPrefix(source)}${stream}`

const definitions = (columns: readonly (readonly [string, string])[]) =>
  columns.map(([name, type]) => `${ident(name)} ${type}`).join(', ')

function partitionCondition(
  partitions: readonly PartitionColumns[],
  types: ReadonlyMap<string, string>,
  alias?: string,
) {
  const prefix = alias ? `${alias}.` : ''
  const each = partitions.map((partition) => {
    const terms = Object.entries(partition).map(
      ([column, value]) =>
        `${prefix}${ident(column)} = try_cast(${literal(String(value))} as ${types.get(column) ?? 'VARCHAR'})`,
    )
    return `(${terms.join(' and ')})`
  })
  return each.join(' or ')
}

export interface KeyBucket {
  index: number
  of: number
}

export interface ReadPart {
  from: number
  to: number
}

export type RowSource = 'live' | 'stage'

interface StoredColumns {
  columns: [string, ColumnType][]
  heldAs: Map<string, string>
  undeclared: string[]
}

interface LandedTableOptions {
  namespace: string
  layout: TableLayout
  role: TableRole
  streamKey: readonly string[]
  parentKey: string[]
  stored: StoredColumns
  history: boolean
  tracksDeleted: boolean
}

export class LandedTable {
  readonly layout: TableLayout
  readonly role: TableRole
  readonly keyColumns: readonly string[]
  readonly columns: readonly [string, ColumnType][]
  readonly liveSql: string
  readonly stageTableName: string
  readonly stageSql: string
  readonly createStage: string
  readonly createLive: readonly string[]
  readonly liveColumnNames: readonly string[]
  readonly asLive: string
  readonly inReadOrder = `order by ${ident(SEQ_COLUMN)}`
  readonly heldAs: ReadonlyMap<string, string>
  readonly undeclared: readonly string[]
  readonly tracksDeleted: boolean
  private readonly versioned: boolean
  private readonly streamKey: readonly string[]

  constructor({
    namespace,
    layout,
    role,
    streamKey,
    parentKey,
    stored,
    history,
    tracksDeleted,
  }: LandedTableOptions) {
    this.layout = layout
    this.role = role
    this.tracksDeleted = role === 'own' && tracksDeleted
    this.columns = stored.columns
    this.heldAs = stored.heldAs
    this.undeclared = stored.undeclared
    this.streamKey = streamKey
    this.keyColumns = role === 'own' ? streamKey : parentKey
    this.liveSql = qualified(namespace, layout.name)
    this.stageTableName = stageName(namespace, layout.name)
    this.stageSql = tempQualified(this.stageTableName)
    this.createStage = `create or replace temp table ${ident(this.stageTableName)} (${definitions(this.stageColumnsOf())})`
    const live = this.liveColumnsOf(history)
    this.liveColumnNames = live.map(([name]) => name)
    this.createLive = [
      `create table if not exists ${this.liveSql} (${definitions(live)})`,
      ...live.map(
        ([name, type]) => `alter table ${this.liveSql} add column if not exists ${ident(name)} ${type}`,
      ),
    ]
    this.asLive = this.asLiveOf(history)
    this.versioned = history && role === 'own'
  }

  undeleted(alias: string) {
    if (!this.tracksDeleted) return 'true'
    const undeleted = `${alias}.${ident(DELETED_COLUMN)} is distinct from true`
    return this.versioned ? `${undeleted} and ${alias}.${ident(ACTIVE_COLUMN)}` : undeleted
  }

  hasColumn(name: string): boolean {
    return this.columns.some(([column]) => column === name)
  }

  liveType(name: string): string {
    const stored = this.columns.find(([column]) => column === name)
    if (!stored) {
      throw new Error(`The table ${this.layout.name} has no column ${name}: name one of its columns.`)
    }
    return this.heldAs.get(name) ?? stored[1]
  }

  get asDeletedVersion() {
    const replaced = [SYNCED_AT_COLUMN, DELETED_COLUMN, VALID_FROM_COLUMN, VALID_TO_COLUMN, ACTIVE_COLUMN]
    return `* exclude (${replaced.map(ident).join(', ')}),
      now()::timestamp as ${ident(SYNCED_AT_COLUMN)}, true as ${ident(DELETED_COLUMN)}, ${OPEN_VERSION}`
  }

  get currentVersions() {
    return `select * exclude (${ident(VALID_TO_COLUMN)}, ${ident(ACTIVE_COLUMN)}) from ${this.liveSql}
       where ${ident(ACTIVE_COLUMN)} and not ${ident(DELETED_COLUMN)}`
  }

  private asLiveOf(history: boolean) {
    const seq = ident(SEQ_COLUMN)
    const syncedAt = ident(SYNCED_AT_COLUMN)
    const stamped = `coalesce(${syncedAt}, now()::timestamp) as ${syncedAt}`
    if (this.role !== 'own') return `* exclude (${seq}, ${syncedAt}), ${stamped}`
    const deleted = ident(DELETED_COLUMN)
    const terms = [`* exclude (${seq}, ${syncedAt}, ${deleted})`, stamped]
    if (this.tracksDeleted) terms.push(`coalesce(${deleted}, false) as ${deleted}`)
    if (history) terms.push(OPEN_VERSION)
    return terms.join(', ')
  }

  keyMatch(a: string, b: string) {
    const groups = new Map<string, string[]>()
    for (const [i, key] of this.streamKey.entries()) {
      const column = this.keyColumns[i]
      if (column === undefined) continue
      const list = groups.get(column)
      if (list) list.push(key)
      else groups.set(column, [key])
    }
    return [...groups.entries()]
      .map(([column, keys]) => {
        const [singleKey] = keys
        if (keys.length === 1 && singleKey !== undefined) {
          return `${a}.${ident(column)} is not distinct from ${b}.${ident(singleKey)}`
        }
        const type = this.liveType(column)
        const folded = keys.map((key) => `try_cast(${b}.${ident(key)} as ${type})`).join(', ')
        return `${a}.${ident(column)} is not distinct from coalesce(${folded})`
      })
      .join(' and ')
  }

  inPart(part: ReadPart, alias?: string) {
    const seq = `${alias ? `${alias}.` : ''}${ident(SEQ_COLUMN)}`
    return `${seq} >= ${part.from} and ${seq} < ${part.to}`
  }

  get carried() {
    return `${ident(SEQ_COLUMN)} = ${SEQ_BEFORE_THE_READ}`
  }

  inKeyBucket(alias: string, bucket: KeyBucket) {
    const keys = this.keyColumns.map((key) => `${alias}.${ident(key)}`).join(', ')
    return `hash(${keys}) % ${bucket.of} = ${bucket.index}`
  }

  sameContent(row: string, source: RowSource, staged: string) {
    const compared = [...this.columns.map(([name]) => name), ERRORS_COLUMN]
    const terms = compared.map((name) => {
      const held = source === 'live' ? this.heldAs.get(name) : undefined
      const value = `${staged}.${ident(name)}`
      return `${row}.${ident(name)} is not distinct from ${held ? `cast(${value} as ${held})` : value}`
    })
    if (this.tracksDeleted) {
      const deleted = ident(DELETED_COLUMN)
      terms.push(`coalesce(${row}.${deleted}, false) = coalesce(${staged}.${deleted}, false)`)
    }
    return `(${terms.join(' and ')})`
  }

  inPartitions(partitions: readonly PartitionColumns[], alias: string): string
  inPartitions(
    partitions: readonly PartitionColumns[],
    alias: string,
    live: ReadonlyMap<string, string>,
  ): string | undefined
  inPartitions(partitions: readonly PartitionColumns[], alias: string, live?: ReadonlyMap<string, string>) {
    if (live === undefined) return partitionCondition(partitions, new Map(this.columns), alias)
    const held = partitions.filter((partition) => Object.keys(partition).every((column) => live.has(column)))
    return held.length > 0 ? partitionCondition(held, live, alias) : undefined
  }

  carriedFrom(live: ReadonlyMap<string, string>): CarriedRows {
    const selected: string[] = []
    const retyped: Retyped[] = []
    for (const [name, type] of this.columns) {
      const held = live.get(name)
      if (held === undefined) continue
      selected.push(ident(name))
      if (held !== type) retyped.push({ name, from: isColumnType(held) ? held : 'VARCHAR', to: type })
    }
    const errors = ident(ERRORS_COLUMN)
    selected.push(live.has(ERRORS_COLUMN) ? errors : `null::JSON as ${errors}`)
    const bookkeeping = this.role === 'own' ? [SYNCED_AT_COLUMN, DELETED_COLUMN] : [SYNCED_AT_COLUMN]
    selected.push(...bookkeeping.filter((name) => live.has(name)).map(ident))
    selected.push(`${SEQ_BEFORE_THE_READ} as ${ident(SEQ_COLUMN)}`)
    return { projection: selected.join(', '), retyped }
  }

  undeclaredIn(live: ReadonlyMap<string, string>): [string, string][] {
    const known = new Set([...this.columns.map(([name]) => name), ...BOOKKEEPING_COLUMNS])
    return [...live].filter(([name]) => !known.has(name))
  }

  keeping(undeclared: readonly (readonly [string, string])[]) {
    return undeclared.map(
      ([name, type]) => `alter table ${this.liveSql} add column if not exists ${ident(name)} ${type}`,
    )
  }

  retypedFrom(was: LandedTable): Retyped[] {
    const types = new Map(was.columns)
    const retyped: Retyped[] = []
    for (const [name, to] of this.columns) {
      const from = types.get(name)
      if (from !== undefined && from !== to) retyped.push({ name, from, to })
    }
    return retyped
  }

  private stageColumnsOf(): [string, ColumnType][] {
    const columns: [string, ColumnType][] = [
      ...this.columns,
      [ERRORS_COLUMN, 'JSON'],
      [SYNCED_AT_COLUMN, 'TIMESTAMP'],
    ]
    if (this.role === 'own') columns.push([DELETED_COLUMN, 'BOOLEAN'])
    columns.push([SEQ_COLUMN, 'BIGINT'])
    return columns
  }

  private liveColumnsOf(history: boolean): [string, string][] {
    const columns: [string, string][] = [
      ...this.columns,
      [ERRORS_COLUMN, 'JSON'],
      [SYNCED_AT_COLUMN, 'TIMESTAMP'],
    ]
    if (this.role !== 'own') return columns
    if (this.tracksDeleted) columns.push([DELETED_COLUMN, 'BOOLEAN DEFAULT false'])
    if (!history) return columns
    columns.push([VALID_FROM_COLUMN, 'TIMESTAMP'], [VALID_TO_COLUMN, 'TIMESTAMP'], [ACTIVE_COLUMN, 'BOOLEAN'])
    return columns
  }

  async append(
    conn: DuckDBConnection,
    rows: TypedRecord[],
    seqOf: (i: number) => number,
    appender?: StageAppender,
  ) {
    if (appender) {
      await appender.appendRows(this.columns, rows, seqOf)
      return
    }
    await appendRowsAsChunks(conn, this.stageTableName, this.columns, this.role === 'own', rows, seqOf)
  }

  async appendColumns(
    conn: DuckDBConnection,
    batches: readonly ColumnBatch[],
    firstSeq: number,
    appender?: StageAppender,
  ) {
    if (appender) {
      await appender.appendColumns(batches, firstSeq)
      return
    }
    await appendColumnBatches(conn, this.stageTableName, this.role === 'own', batches, firstSeq)
  }
}

export interface KeptType {
  table: string
  column: string
  declared: ColumnType
  held: ColumnType
}

function parentKeyTypes(parentKey: readonly string[], streamKey: readonly string[], parent: LandedTable) {
  const types = new Map<string, ColumnType>()
  const parentTypes = new Map(parent.columns)
  for (const [i, column] of parentKey.entries()) {
    const streamColumn = streamKey[i]
    const type = streamColumn === undefined ? undefined : parentTypes.get(streamColumn)
    if (type !== undefined && !types.has(column)) types.set(column, type)
  }
  return types
}

export class LandedTables {
  readonly own: LandedTable
  readonly children: readonly LandedTable[]
  readonly seen: string
  readonly seenTable: string
  readonly seenKeys: readonly (readonly [string, string])[]
  readonly createSeen: string
  private readonly seenInsert: string
  readonly latestPerKey: string
  readonly keptTypes: readonly KeptType[]

  private constructor(namespace: string, own: LandedTable, children: LandedTable[], keptTypes: KeptType[]) {
    this.own = own
    this.children = children
    this.keptTypes = keptTypes
    this.seenTable = seenName(namespace, own.layout.name)
    this.seen = qualified(STAGE_SCHEMA, this.seenTable)
    const { primaryKey } = own.layout
    const hasAllKeys = primaryKey.every((key) => own.hasColumn(key))
    this.seenKeys = hasAllKeys ? primaryKey.map((key) => [key, own.liveType(key)] as const) : []
    this.createSeen =
      this.seenKeys.length > 0 ? `create or replace table ${this.seen} (${definitions(this.seenKeys)})` : ''
    const keys = primaryKey.map(ident).join(', ')
    const seq = ident(SEQ_COLUMN)
    this.seenInsert = `insert into ${this.seen} select distinct ${keys} from ${own.stageSql}
      where ${ident(DELETED_COLUMN)} is distinct from true`
    this.latestPerKey =
      primaryKey.length > 0 ? `qualify row_number() over (partition by ${keys} order by ${seq} desc) = 1` : ''
  }

  recordSeen(fromSeq: number) {
    return `${this.seenInsert} and ${ident(SEQ_COLUMN)} >= ${fromSeq}`
  }

  itemsOfLatest(part?: ReadPart) {
    const seq = ident(SEQ_COLUMN)
    const deleted = ident(DELETED_COLUMN)
    const within = part ? ` where ${this.own.inPart(part)}` : ''
    const latest = `select ${seq}, ${deleted} from ${this.own.stageSql}${within} ${this.latestPerKey}`
    return `${seq} in (select ${seq} from (${latest}) where ${deleted} is distinct from true)`
  }

  itemOfCarried(child: LandedTable, alias: string) {
    const seq = ident(SEQ_COLUMN)
    return `exists (select 1 from ${this.own.stageSql} s where s.${seq} = ${SEQ_BEFORE_THE_READ} and ${child.keyMatch(alias, 's')})`
  }

  static forLive(stream: LandedStream, mode: WriteMode, live: LiveTypes) {
    const deletes = live.get(stream.layout.table.name)?.has(DELETED_COLUMN) ? 'mark' : 'remove'
    return LandedTables.build(stream, mode, live, deletes)
  }

  static build(
    { layout, namespace }: LandedStream,
    mode: WriteMode,
    live?: LiveTypes,
    deletes: DeleteHandling = 'mark',
  ) {
    const history = mode === 'append_history'
    const tracksDeleted = history || deletes === 'mark'
    const streamKey = layout.table.primaryKey
    const kept: KeptType[] = []
    const stored = (table: TableLayout, typedAs: ReadonlyMap<string, ColumnType>): StoredColumns => {
      const heldAs = new Map<string, string>()
      const liveTable = live?.get(table.name)
      const columns = Object.entries(table.columns).map(([name, spec]): [string, ColumnType] => {
        const declared = typedAs.get(name) ?? spec
        const held = liveTable?.get(name)
        if (held === undefined || held === declared) return [name, declared]
        if (!isColumnType(held)) {
          heldAs.set(name, held)
          return [name, declared]
        }
        kept.push({ table: table.name, column: name, declared, held })
        return [name, held]
      })
      const known = new Set([...Object.keys(table.columns), ...BOOKKEEPING_COLUMNS])
      const undeclared = liveTable ? [...liveTable.keys()].filter((name) => !known.has(name)) : []
      return { columns, heldAs, undeclared }
    }
    const landed = (
      table: TableLayout,
      role: TableRole,
      parentKey: string[],
      typedAs: ReadonlyMap<string, ColumnType>,
    ) =>
      new LandedTable({
        namespace,
        layout: table,
        role,
        streamKey,
        parentKey,
        stored: stored(table, typedAs),
        history,
        tracksDeleted,
      })
    const own = landed(layout.table, 'own', [], new Map())
    const children = layout.children.map((child) =>
      landed(child, 'child', child.parentKey, parentKeyTypes(child.parentKey, streamKey, own)),
    )
    return new LandedTables(namespace, own, children, kept)
  }

  parentKeyHeldBy(table: LandedTable): HeldParentKey[] {
    if (table.role === 'own') return []
    const heldAs = new Map(this.own.columns)
    return table.keyColumns.flatMap((column, i) => {
      const parentColumn = this.own.keyColumns[i]
      const type = parentColumn === undefined ? undefined : heldAs.get(parentColumn)
      return parentColumn === undefined || type === undefined ? [] : [{ column, parentColumn, heldAs: type }]
    })
  }

  get warnings() {
    return this.keptTypes.map(({ table, column, declared, held }) =>
      keptColumnType(table, column, declared, held),
    )
  }

  async appendChildren(
    conn: DuckDBConnection,
    children: readonly ChildRows[],
    firstSeq: number,
    appenderFor?: (child: LandedTable) => Promise<StageAppender>,
  ) {
    for (const child of this.children) {
      const rows: TypedRecord[] = []
      const seqs: number[] = []
      for (const [i, own] of children.entries()) {
        for (const row of own[child.layout.name] ?? []) {
          rows.push(row)
          seqs.push(firstSeq + i)
        }
      }
      if (rows.length === 0) continue
      const appender = appenderFor ? await appenderFor(child) : undefined
      await child.append(conn, rows, (i) => seqs[i] ?? firstSeq, appender)
    }
  }

  get all(): LandedTable[] {
    return [this.own, ...this.children]
  }

  named(table: string): LandedTable {
    const landed = this.all.find((each) => each.layout.name === table)
    if (!landed) {
      const names = this.all.map((each) => each.layout.name)
      throw new Error(
        `The stream ${this.own.layout.name} writes no table named ${table}: ask for one of ${names.join(', ')}.`,
      )
    }
    return landed
  }
}
