import { UTC, type Timezone } from '@etlo/calendar'
import { ident, literal } from '../db/sql.ts'
import type { TablesStore } from '../db/meta/index.ts'
import {
  MAX_TRACKED_PARTITIONS,
  type ModelBuildState,
  type PartitionTouch,
  type TableDelta,
} from '../db/table-delta.ts'
import type { Warehouse, WarehouseTable } from '../db/warehouse.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { ModelColumnReads } from './column-lineage.ts'
import {
  analyzePartitionSafety,
  diagnosePartitionSafety,
  type PartitionFallbackReason,
  type PartitionSafetyDiagnosis,
} from './partition-safety.ts'

export { diagnosePartitionSafety, type PartitionFallbackReason, type PartitionSafetyDiagnosis }

export type IncrementalPlan =
  | { kind: 'full' }
  | {
      kind: 'incremental'
      partitionColumn: string
      columnKind: 'date' | 'timestamp'
      dates: string[]
      whereSql: string
    }

type TableColumns = ReadonlyMap<string, readonly string[]>

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const utc = Date.UTC(y ?? 0, (m ?? 1) - 1, (d ?? 1) + deltaDays)
  return new Date(utc).toISOString().slice(0, 10)
}

function expandTouchDates(
  touch: PartitionTouch,
  timezone: Timezone,
  usesLocalTime: boolean,
  out: Set<string>,
): boolean {
  if (touch.kind !== 'dates') return false
  const needsPad = touch.dateType === 'timestamp' && (timezone !== UTC || usesLocalTime)
  for (const date of touch.dates) {
    if (needsPad) {
      out.add(shiftIsoDate(date, -1))
      out.add(date)
      out.add(shiftIsoDate(date, 1))
    } else {
      out.add(date)
    }
    if (out.size > MAX_TRACKED_PARTITIONS) return false
  }
  return true
}

function coalesceDateRanges(sortedDates: readonly string[]): [start: string, endExclusive: string][] {
  const ranges: [string, string][] = []
  for (const date of sortedDates) {
    const nextDay = shiftIsoDate(date, 1)
    const last = ranges.at(-1)
    if (last && last[1] === date) last[1] = nextDay
    else ranges.push([date, nextDay])
  }
  return ranges
}

function partitionWhereSql(
  column: string,
  columnKind: 'date' | 'timestamp',
  sortedDates: readonly string[],
): string {
  const col = ident(column)
  if (columnKind === 'date') {
    const list = sortedDates.map((date) => `date ${literal(date)}`).join(', ')
    return `${col} in (${list})`
  }
  const ranges = coalesceDateRanges(sortedDates).map(
    ([start, end]) =>
      `(${col} >= timestamp ${literal(`${start} 00:00:00`)} and ${col} < timestamp ${literal(`${end} 00:00:00`)})`,
  )
  return ranges.length === 1 ? (ranges[0] ?? '') : `(${ranges.join(' or ')})`
}

function onlyUnreadColumnsChanged(
  modelReads: ModelColumnReads,
  depKey: string,
  changedColumns: 'all' | string[],
): boolean {
  if (modelReads.kind !== 'columns' || changedColumns === 'all') return false
  const readCols = modelReads.byTable.get(depKey)
  return readCols !== undefined && !changedColumns.some((col) => readCols.has(col))
}

interface TouchContext {
  tables: TablesStore
  modelReads: ModelColumnReads
  sourceColsByTable: TableColumns
  timezone: Timezone
  usesLocalTime: boolean
}

function collectDepTouchedDates(
  dep: string,
  oldRev: number,
  newRev: number,
  options: TouchContext,
  out: Set<string>,
): 'ok' | 'full' {
  if (oldRev <= 0 || newRev < oldRev) return 'full'
  const delta = options.tables.changesSince(dep, oldRev, newRev)
  if (delta.kind !== 'incremental') return 'full'
  const depKey = dep.toLowerCase()
  if (onlyUnreadColumnsChanged(options.modelReads, depKey, delta.changedColumns)) return 'ok'
  const sourceCols = options.sourceColsByTable.get(depKey)
  if (!sourceCols || sourceCols.length === 0) return 'full'
  for (const srcCol of sourceCols) {
    const touch = delta.partitions[srcCol.toLowerCase()]
    if (!touch || !expandTouchDates(touch, options.timezone, options.usesLocalTime, out)) return 'full'
  }
  return 'ok'
}

type TouchedDates = { kind: 'dates'; dates: string[] } | { kind: 'full' }

function collectTouchedDates(
  options: TouchContext & {
    dependencies: readonly string[]
    revisions: ReadonlyMap<string, number>
    savedState: ModelBuildState
  },
): TouchedDates {
  const touched = new Set<string>()
  for (const dep of options.dependencies) {
    const newRev = options.revisions.get(dep) ?? 0
    const oldRev = options.savedState.depRevisions[dep] ?? 0
    if (newRev === oldRev) continue
    if (collectDepTouchedDates(dep, oldRev, newRev, options, touched) === 'full') return { kind: 'full' }
  }
  return touched.size === 0 ? { kind: 'full' } : { kind: 'dates', dates: [...touched].sort() }
}

function livePartitionColumn(
  model: ModelFile,
  tablesByKey: ReadonlyMap<string, WarehouseTable>,
): { name: string; kind: 'date' | 'timestamp' } | null {
  if (model.sidecar.kind !== 'valid' || model.sidecar.partitionBy === undefined) return null
  const liveTable = tablesByKey.get(`models.${model.name}`.toLowerCase())
  if (!liveTable) return null
  const partColLower = model.sidecar.partitionBy.toLowerCase()
  const col = liveTable.columns.find((candidate) => candidate.name.toLowerCase() === partColLower)
  if (!col || (col.kind !== 'date' && col.kind !== 'timestamp')) return null
  return { name: col.name, kind: col.kind }
}

export function deltaForIncrementalPlan(plan: Extract<IncrementalPlan, { kind: 'incremental' }>): TableDelta {
  return {
    kind: 'incremental',
    changedColumns: 'all',
    partitions: {
      [plan.partitionColumn.toLowerCase()]: {
        kind: 'dates',
        dateType: plan.columnKind,
        dates: plan.dates,
      },
    },
  }
}

export async function planIncrementalBuild(options: {
  db: Warehouse
  model: ModelFile
  dependencies: readonly string[]
  definitionKey: string
  revisions: ReadonlyMap<string, number>
  savedState: ModelBuildState | undefined
  tables: TablesStore
  tablesByKey: ReadonlyMap<string, WarehouseTable>
  tableColumns: TableColumns
  modelReads: ModelColumnReads
  timezone: Timezone
}): Promise<IncrementalPlan> {
  const { db, model, definitionKey, savedState, tablesByKey, tableColumns } = options
  if (!savedState || savedState.definitionKey !== definitionKey) return { kind: 'full' }
  const livePartCol = livePartitionColumn(model, tablesByKey)
  if (!livePartCol) return { kind: 'full' }

  const parsed = await db.parseSqlAst(model.sql)
  const safety = analyzePartitionSafety(parsed, livePartCol.name, tableColumns)
  if (!safety.safe) return { kind: 'full' }

  const touched = collectTouchedDates({
    dependencies: options.dependencies,
    revisions: options.revisions,
    savedState,
    tables: options.tables,
    modelReads: options.modelReads,
    sourceColsByTable: safety.sourceColsByTable,
    timezone: options.timezone,
    usesLocalTime: safety.usesLocalTime,
  })
  if (touched.kind === 'full') return { kind: 'full' }

  return {
    kind: 'incremental',
    partitionColumn: livePartCol.name,
    columnKind: livePartCol.kind,
    dates: touched.dates,
    whereSql: partitionWhereSql(livePartCol.name, livePartCol.kind, touched.dates),
  }
}
