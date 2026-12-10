import { rangeOf, sum, type CellRange } from '~/features/dashboard/widgets/cells'
import { xyColumns, type Result } from '~/features/dashboard/widgets/chart-series'
import { displayValue, labelOf } from '~/features/dashboard/drill/drill-actions'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { WidgetDef } from '~/lib/engine'

export interface PivotColumn {
  value: unknown
  label: string
}

export interface PivotRow {
  value: unknown
  label: string
  cells: unknown[]
  total: number | null
}

export interface PivotGrid {
  x: string
  series: string
  rows: PivotRow[]
  columns: PivotColumn[]
  totals: { columns: (number | null)[]; grand: number | null } | null
  range: CellRange | null
  print: PrintStyle
}

export function pivotGrid(widget: WidgetDef, result: Result): PivotGrid {
  const { x, y } = xyColumns(widget)
  const series = widget.series
  if (series === undefined) {
    throw new Error(
      `pivot widget "${widget.id}" needs series; save the dashboard again so the engine checks it`,
    )
  }
  const labels = widget.columns ?? {}
  const totals = widget.totals !== false

  const columns: PivotColumn[] = []
  const columnIndex = new Map<string, number>()
  const rows: PivotRow[] = []
  const rowByKey = new Map<string, PivotRow>()
  for (const row of result.rows) {
    const columnKey = String(row[series])
    let c = columnIndex.get(columnKey)
    if (c === undefined) {
      c = columns.length
      columnIndex.set(columnKey, c)
      columns.push({ value: row[series], label: labelOf(row[series], labels) })
    }
    const rowKey = String(row[x])
    let target = rowByKey.get(rowKey)
    if (!target) {
      target = { value: row[x], label: displayValue(row[x]), cells: [], total: null }
      rowByKey.set(rowKey, target)
      rows.push(target)
    }
    target.cells[c] = row[y] ?? undefined
  }
  for (const row of rows) {
    // JS: map skips the holes of a sparse array, so each row is filled out to one entry per column.
    row.cells = Array.from({ length: columns.length }, (_, c) => row.cells[c])
    if (totals) row.total = sum(row.cells)
  }

  return {
    x,
    series,
    rows,
    columns,
    totals: totals ? columnTotals(rows, columns.length) : null,
    range: rangeOf(rows.flatMap((row) => row.cells)),
    print: printStyle(widget, y),
  }
}

function columnTotals(rows: PivotRow[], count: number) {
  const columns = Array.from({ length: count }, (_, c) => sum(rows.map((row) => row.cells[c])))
  return { columns, grand: sum(columns) }
}

export type PivotDisplayMode = 'values' | 'row-percent' | 'column-percent' | 'total-percent'

export const PIVOT_DISPLAY_OPTIONS: readonly { mode: PivotDisplayMode; label: string }[] = [
  { mode: 'values', label: 'Values' },
  { mode: 'row-percent', label: '% of row' },
  { mode: 'column-percent', label: '% of column' },
  { mode: 'total-percent', label: '% of total' },
]

export function pivotDisplayLabel(mode: PivotDisplayMode): string {
  switch (mode) {
    case 'values':
      return 'Values'
    case 'row-percent':
      return '% of row'
    case 'column-percent':
      return '% of column'
    case 'total-percent':
      return '% of total'
  }
}

export type PivotSortTarget = { kind: 'column'; column: string } | { kind: 'total' }

export interface PivotSort {
  target: PivotSortTarget
  direction: 'asc' | 'desc'
}

function samePivotTarget(a: PivotSortTarget, b: PivotSortTarget): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'total' || b.kind === 'total') return true
  return a.column === b.column
}

export function nextPivotSort(current: PivotSort | null, target: PivotSortTarget): PivotSort | null {
  if (current === null || !samePivotTarget(current.target, target)) {
    return { target, direction: 'desc' }
  }
  return current.direction === 'desc' ? { target, direction: 'asc' } : null
}

function pivotSortValue(row: PivotRow, columnIndex: number, target: PivotSortTarget): number | null {
  if (target.kind === 'total') return row.total
  if (columnIndex === -1) return null
  const cell = row.cells[columnIndex]
  return typeof cell === 'number' ? cell : null
}

export function sortPivotRows(
  rows: readonly PivotRow[],
  columns: readonly PivotColumn[],
  sort: PivotSort | null,
  rawRows?: readonly PivotRow[],
): PivotRow[] {
  if (sort === null) return [...rows]
  const sign = sort.direction === 'asc' ? 1 : -1
  const { target } = sort
  const columnIndex =
    target.kind === 'column' ? columns.findIndex((column) => String(column.value) === target.column) : -1
  const indexed = rows.map((row, index) => ({
    row,
    value: pivotSortValue(
      target.kind === 'total' && rawRows ? (rawRows[index] ?? row) : row,
      columnIndex,
      target,
    ),
  }))
  indexed.sort((a, b) => {
    if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null)
    return sign * (a.value - b.value)
  })
  return indexed.map((entry) => entry.row)
}

function shareOf(numerator: unknown, denominator: number | null): number | null | undefined {
  if (numerator === undefined) return undefined
  if (typeof numerator !== 'number' || denominator === null || denominator === 0) return null
  return numerator / denominator
}

function numberShare(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator === 0) return null
  return numerator / denominator
}

function cellDenominator(
  mode: Exclude<PivotDisplayMode, 'values'>,
  rowTotal: number | null,
  colTotal: number | null,
  grandTotal: number | null,
): number | null {
  switch (mode) {
    case 'row-percent':
      return rowTotal
    case 'column-percent':
      return colTotal
    case 'total-percent':
      return grandTotal
  }
}

export function pivotDisplayGrid(grid: PivotGrid, mode: PivotDisplayMode): PivotGrid {
  if (mode === 'values') return grid
  const rowSums = grid.rows.map((row) => sum(row.cells))
  const colSums = grid.columns.map((_, c) => sum(grid.rows.map((row) => row.cells[c])))
  const grandSum = sum(colSums)
  const rows: PivotRow[] = grid.rows.map((row, r) => {
    const rowSum = rowSums[r] ?? null
    const cells = row.cells.map((cell, c) =>
      shareOf(cell, cellDenominator(mode, rowSum, colSums[c] ?? null, grandSum)),
    )
    const total =
      grid.totals === null ? null : numberShare(rowSum, mode === 'row-percent' ? rowSum : grandSum)
    return { ...row, cells, total }
  })
  const totals =
    grid.totals === null
      ? null
      : {
          columns: colSums.map((colSum) =>
            numberShare(colSum, mode === 'column-percent' ? colSum : grandSum),
          ),
          grand: numberShare(grandSum, grandSum),
        }
  return {
    ...grid,
    rows,
    totals,
    range: rangeOf(rows.flatMap((row) => row.cells)),
    print: { format: 'percent' },
  }
}
