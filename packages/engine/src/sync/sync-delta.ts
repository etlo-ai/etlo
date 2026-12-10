import type { DuckDBConnection } from '@duckdb/node-api'
import {
  FULL_DELTA,
  MAX_TRACKED_PARTITIONS,
  type PartitionTouch,
  type TableDelta,
  type TableDeltaRecorder,
} from '../db/table-delta.ts'
import { ident } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { DELETED_COLUMN, ERRORS_COLUMN, SYNCED_AT_COLUMN } from './destination.ts'
import { currentView } from './duckdb-landing.ts'
import { HAD_LIVE_COLUMN, hydratedMarkStageSql } from './duckdb-merge.ts'
import { SEQ_COLUMN, type LandedTable, type LandedTables } from './landed-table.ts'

interface TemporalColumn {
  name: string
  dateType: 'date' | 'timestamp'
}

function temporalColumnsOf(table: LandedTable): TemporalColumn[] {
  const result: TemporalColumn[] = []
  for (const [name, type] of table.columns) {
    if (type === 'DATE') result.push({ name, dateType: 'date' })
    else if (type === 'TIMESTAMP') result.push({ name, dateType: 'timestamp' })
  }
  return result
}

function stagedValueSql(table: LandedTable, name: string): string {
  const col = ident(name)
  const held = table.heldAs.get(name)
  return held ? `try_cast(s.${col} as ${held})` : `s.${col}`
}

function latestStagedSubquery(table: LandedTable, hasTombstones: boolean): string {
  if (table.tracksDeleted) return hydratedMarkStageSql(table, { includeSyncedAt: false, hasTombstones })
  const keySet = new Set(table.keyColumns)
  const keys = [...keySet].map(ident)
  const nonKey = [...table.columns.map(([name]) => name), ERRORS_COLUMN].filter((name) => !keySet.has(name))
  const partition = keys.join(', ')
  const seq = ident(SEQ_COLUMN)
  const deleted = ident(DELETED_COLUMN)
  const columns = [...keys, ...nonKey.map(ident)]
  return `select ${columns.join(', ')}, coalesce(${deleted}, false) as ${deleted},
      false as ${ident(HAD_LIVE_COLUMN)}
    from ${table.stageSql}
    qualify lead(${seq}) over (partition by ${partition} order by ${seq}) is null`
}

function comparedColumnExpr(table: LandedTable, name: string, index: number, keyCol: string): string {
  const col = ident(name)
  const stagedVal = stagedValueSql(table, name)
  if (!table.tracksDeleted) {
    return `coalesce(bool_or(t.${keyCol} is not null and not s.${ident(DELETED_COLUMN)} and t.${col} is distinct from ${stagedVal}), false) as c_${index}`
  }
  const nextVal = `case when s.${ident(DELETED_COLUMN)} then coalesce(${stagedVal}, t.${col}) else ${stagedVal} end`
  return `coalesce(bool_or(t.${keyCol} is not null and t.${col} is distinct from ${nextVal}), false) as c_${index}`
}

function formatDateValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null
}

function partitionsFromIndexedRows(
  temporal: readonly TemporalColumn[],
  rows: readonly { idx: number | string; d: unknown }[],
): Record<string, PartitionTouch> {
  const byIndex: unknown[][] = temporal.map(() => [])
  for (const row of rows) byIndex[Number(row.idx)]?.push(row.d)
  const partitions: Record<string, PartitionTouch> = {}
  temporal.forEach((col, index) => {
    const values = byIndex[index] ?? []
    if (values.length > MAX_TRACKED_PARTITIONS) {
      partitions[col.name.toLowerCase()] = { kind: 'all' }
      return
    }
    const dates: string[] = []
    let all = false
    for (const value of values) {
      if (value === null || value === undefined) {
        all = true
        break
      }
      const formatted = formatDateValue(value)
      if (formatted === null) {
        all = true
        break
      }
      dates.push(formatted)
    }
    partitions[col.name.toLowerCase()] = all
      ? { kind: 'all' }
      : { kind: 'dates', dateType: col.dateType, dates: dates.sort() }
  })
  return partitions
}

function parseChangedColumns(
  row: Record<string, unknown> | undefined,
  compared: readonly string[],
  undeclared: readonly string[],
): 'all' | string[] {
  if (!row || row._row_set_changed === true) return 'all'
  const changed: string[] = []
  if (row._any_matched === true) changed.push(SYNCED_AT_COLUMN.toLowerCase())
  compared.forEach((name, index) => {
    if (row[`c_${index}`] === true) changed.push(name.toLowerCase())
  })
  undeclared.forEach((name, index) => {
    if (row[`u_${index}`] === true) changed.push(name.toLowerCase())
  })
  return changed.sort()
}

function comparedRowFlag(table: LandedTable, name: string, index: number, keyCol: string): string {
  const col = ident(name)
  const stagedVal = stagedValueSql(table, name)
  if (!table.tracksDeleted) {
    return `(t.${keyCol} is not null and not s.${ident(DELETED_COLUMN)} and t.${col} is distinct from ${stagedVal}) as c_${index}`
  }
  const nextVal = `case when s.${ident(DELETED_COLUMN)} then coalesce(${stagedVal}, t.${col}) else ${stagedVal} end`
  return `(t.${keyCol} is not null and t.${col} is distinct from ${nextVal}) as c_${index}`
}

async function captureMergeDelta(
  conn: DuckDBConnection,
  table: LandedTable,
  hasTombstones: boolean,
): Promise<TableDelta> {
  const staged = latestStagedSubquery(table, hasTombstones)
  const [firstKey] = table.keyColumns
  if (!firstKey) throw new Error(`Merge table ${table.layout.name} has no key columns`)
  const keyCol = ident(firstKey)
  const keySet = new Set(table.keyColumns)
  const deleted = ident(DELETED_COLUMN)
  const compared = [...table.columns.map(([name]) => name), ERRORS_COLUMN].filter((name) => !keySet.has(name))
  const matchedLive = `t.${keyCol} is not null and not s.${deleted}`
  const hadLive = ident(HAD_LIVE_COLUMN)
  const deletedChanged = table.tracksDeleted
    ? `(t.${deleted} is distinct from s.${deleted} or (s.${deleted} and s.${hadLive}))`
    : `s.${deleted}`
  const temporal = temporalColumnsOf(table)
  if (temporal.length === 0) {
    const exprs = [
      `coalesce(bool_or(t.${keyCol} is null or ${deletedChanged}), false) as _row_set_changed`,
      `coalesce(bool_or(t.${keyCol} is not null), false) as _any_matched`,
      ...compared.map((name, index) => comparedColumnExpr(table, name, index, keyCol)),
      ...table.undeclared.map(
        (name, index) =>
          `coalesce(bool_or(${matchedLive} and t.${ident(name)} is not null), false) as u_${index}`,
      ),
    ]
    const reader = await conn.runAndReadAll(
      `select ${exprs.join(', ')} from (${staged}) s left join ${table.liveSql} t on ${table.keyMatch('t', 's')}`,
    )
    const row = reader.getRowObjectsJson()[0] as Record<string, unknown> | undefined
    return {
      kind: 'incremental',
      changedColumns: parseChangedColumns(row, compared, table.undeclared),
      partitions: {},
    }
  }
  const temp = '__etlo_merge_delta'
  const projections = [
    `(t.${keyCol} is null or ${deletedChanged}) as _row_set_changed`,
    `(t.${keyCol} is not null) as _any_matched`,
    ...compared.map((name, index) => comparedRowFlag(table, name, index, keyCol)),
    ...table.undeclared.map(
      (name, index) => `(${matchedLive} and t.${ident(name)} is not null) as u_${index}`,
    ),
    ...temporal.flatMap((col, index) => {
      const stagedCol = stagedValueSql(table, col.name)
      const stagedCond = table.tracksDeleted
        ? `(not s.${deleted} or s.${hadLive} or ${stagedCol} is not null or t.${keyCol} is null)`
        : `(not s.${deleted})`
      return [
        `${stagedCond} as s_ok_${index}`,
        `cast(${stagedCol} as date) as s_d_${index}`,
        `cast(t.${ident(col.name)} as date) as t_d_${index}`,
      ]
    }),
  ]
  await conn.run(
    `create or replace temp table ${temp} as select ${projections.join(', ')} from (${staged}) s left join ${table.liveSql} t on ${table.keyMatch('t', 's')}`,
  )
  try {
    const diffExprs = [
      'coalesce(bool_or(_row_set_changed), false) as _row_set_changed',
      'coalesce(bool_or(_any_matched), false) as _any_matched',
      ...compared.map((_, index) => `coalesce(bool_or(c_${index}), false) as c_${index}`),
      ...table.undeclared.map((_, index) => `coalesce(bool_or(u_${index}), false) as u_${index}`),
    ]
    const diffReader = await conn.runAndReadAll(`select ${diffExprs.join(', ')} from ${temp}`)
    const diffRow = diffReader.getRowObjectsJson()[0] as Record<string, unknown> | undefined
    const limit = MAX_TRACKED_PARTITIONS + 1
    const dateUnion = temporal
      .map(
        (_, index) =>
          `(select ${index} as idx, d::varchar as d from (select distinct s_d_${index} as d from ${temp} where s_ok_${index} union select distinct t_d_${index} as d from ${temp} where _any_matched) limit ${limit})`,
      )
      .join(' union all ')
    const datesReader = await conn.runAndReadAll(dateUnion)
    const dateRows = datesReader.getRowObjectsJson() as { idx: number | string; d: unknown }[]
    return {
      kind: 'incremental',
      changedColumns: parseChangedColumns(diffRow, compared, table.undeclared),
      partitions: partitionsFromIndexedRows(temporal, dateRows),
    }
  } finally {
    await conn.run(`drop table if exists ${temp}`)
  }
}

async function captureAppendDelta(conn: DuckDBConnection, table: LandedTable): Promise<TableDelta> {
  const temporal = temporalColumnsOf(table)
  if (temporal.length === 0) return { kind: 'incremental', changedColumns: 'all', partitions: {} }
  const filter = table.tracksDeleted ? '' : ` where s.${ident(DELETED_COLUMN)} is distinct from true`
  const limit = MAX_TRACKED_PARTITIONS + 1
  const union = temporal
    .map(
      (col, index) =>
        `(select distinct ${index} as idx, cast(${stagedValueSql(table, col.name)} as date)::varchar as d from ${table.stageSql} s${filter} limit ${limit})`,
    )
    .join(' union all ')
  const reader = await conn.runAndReadAll(union)
  const rows = reader.getRowObjectsJson() as { idx: number | string; d: unknown }[]
  return {
    kind: 'incremental',
    changedColumns: 'all',
    partitions: partitionsFromIndexedRows(temporal, rows),
  }
}

export async function captureStageDelta(
  conn: DuckDBConnection,
  table: LandedTable,
  mode: WriteMode,
  keyed: boolean,
  hasTombstones = true,
): Promise<TableDelta> {
  if (mode === 'merge' && keyed) return captureMergeDelta(conn, table, hasTombstones)
  if (mode === 'append') return captureAppendDelta(conn, table)
  return FULL_DELTA
}

export function emitStreamDeltas(
  record: TableDeltaRecorder | undefined,
  namespace: string,
  landed: LandedTables,
  history: boolean,
  delta: TableDelta,
) {
  if (!record) return
  record(`${namespace}.${landed.own.layout.name}`, delta)
  if (history) record(`${namespace}.${currentView(landed.own.layout.name)}`, FULL_DELTA)
  for (const child of landed.children) record(`${namespace}.${child.layout.name}`, FULL_DELTA)
}
