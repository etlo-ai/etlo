import { heatLevel, rangeOf, sum, type CellRange } from '~/features/dashboard/widgets/cells'
import { xyColumns, type Result } from '~/features/dashboard/widgets/chart-series'
import { displayValue } from '~/features/dashboard/drill/drill-actions'
import { dateLabel, grainLabel, inferGrain } from '~/features/dashboard/filters/grain'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { Grain, ValueFormat, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'

export const COHORT_FORMAT: ValueFormat = 'percent'

const WHOLE_SHARE: CellRange = { min: 0, max: 1 }

export interface CohortPeriod {
  value: unknown
  label: string
  title: string
}

export interface CohortRow {
  value: unknown
  label: string
  size: number | null
  cells: (number | undefined)[]
}

interface CohortSize {
  label: string
  total: number | null
  print: PrintStyle
}

export interface CohortGrid {
  x: string
  series: string
  rows: CohortRow[]
  periods: CohortPeriod[]
  size: CohortSize | null
  average: (number | undefined)[] | null
  range: CellRange | null
  print: PrintStyle
}

type Records = Result['rows']
type Labels = NonNullable<WidgetDef['columns']>

interface CohortColumns {
  x: string
  y: string
  series: string
  size: string | undefined
}

export function cohortGrid(widget: WidgetDef, result: Result): CohortGrid {
  const { x, y } = xyColumns(widget)
  const series = widget.series
  if (series === undefined) {
    throw new Error(
      `cohort widget "${widget.id}" needs series; save the dashboard again so the engine checks it`,
    )
  }
  const labels = widget.columns ?? {}
  const periods = cohortPeriods(result.rows, series, labels)
  const rows = cohortRows(result.rows, { x, y, series, size: widget.size }, periods)
  const style = printStyle(widget, y)
  const print = { ...style, format: style.format ?? COHORT_FORMAT }
  return {
    x,
    series,
    rows,
    periods,
    size: widget.size === undefined ? null : cohortSize(widget, widget.size, rows),
    average: widget.totals === false ? null : periodAverages(rows, periods.length),
    range: heatRange(widget, print, rows),
    print,
  }
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function periodNumber(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return finite(value)
  return finite(Number(value))
}

function cohortPeriods(records: Records, series: string, labels: Labels): CohortPeriod[] {
  const values = new Map<string, unknown>()
  for (const record of records) {
    const key = String(record[series])
    if (!values.has(key)) values.set(key, record[series])
  }
  const found = [...values.values()].map((value) => ({ value, number: periodNumber(value) }))
  const numbered = found.every((period) => period.number !== null)
  if (numbered) found.sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
  return found.map(({ value }) => {
    const text = displayValue(value)
    const label = labels[text]?.label
    return { value, label: label ?? text, title: label ?? (numbered ? `Period ${text}` : text) }
  })
}

function cohortLabel(value: unknown, grain: Grain | null): string {
  if (value === null || value === undefined) return displayValue(value)
  if (grain !== null) return grainLabel(value, grain)
  return dateLabel(value) ?? displayValue(value)
}

function cohortRows(records: Records, columns: CohortColumns, periods: CohortPeriod[]): CohortRow[] {
  const periodIndex = new Map(periods.map((period, c) => [String(period.value), c]))
  const grain = inferGrain(records.map((record) => record[columns.x]))
  const rows: CohortRow[] = []
  const byCohort = new Map<string, CohortRow>()
  for (const record of records) {
    const value = record[columns.x]
    const key = String(value)
    let row = byCohort.get(key)
    if (row === undefined) {
      row = { value, label: cohortLabel(value, grain), size: null, cells: periods.map(() => undefined) }
      byCohort.set(key, row)
      rows.push(row)
    }
    const c = periodIndex.get(String(record[columns.series]))
    if (c !== undefined) row.cells[c] = finite(record[columns.y]) ?? undefined
    if (columns.size !== undefined) row.size ??= finite(record[columns.size])
  }
  return rows
}

function cohortSize(widget: WidgetDef, column: string, rows: CohortRow[]): CohortSize {
  return {
    label: widget.columns?.[column]?.label ?? 'Size',
    total: sum(rows.map((row) => row.size)),
    print: printStyle(widget, column, { inherit: false }),
  }
}

function periodAverages(rows: CohortRow[], count: number): (number | undefined)[] {
  const weighted = rows.some((row) => row.size !== null && row.size > 0)
  return Array.from({ length: count }, (_, c) => {
    let total = 0
    let weight = 0
    for (const row of rows) {
      const cell = row.cells[c]
      const rowWeight = weighted ? (row.size ?? 0) : 1
      if (cell === undefined || rowWeight <= 0) continue
      total += cell * rowWeight
      weight += rowWeight
    }
    return weight > 0 ? total / weight : undefined
  })
}

function heatRange(widget: WidgetDef, print: PrintStyle, rows: CohortRow[]): CellRange | null {
  if (widget.heat === false) return null
  if (print.format === 'percent') return WHOLE_SHARE
  return rangeOf(rows.flatMap((row) => row.cells))
}

export function cohortHeat(cell: number | undefined, grid: CohortGrid): number | null {
  const level = heatLevel(cell, grid.range)
  return level === null ? null : Math.min(1, Math.max(0, level))
}

export function cohortCellTitle(
  grid: CohortGrid,
  row: CohortRow,
  c: number,
  currency?: string,
): string | undefined {
  const cell = row.cells[c]
  const period = grid.periods[c]
  if (cell === undefined || period === undefined) return undefined
  const parts = [row.label, period.title, formatValue(cell, { ...grid.print, compact: false, currency })]
  if (grid.print.format === 'percent' && grid.size !== null && row.size !== null) {
    const count = (value: number) => formatValue(value, { ...grid.size?.print, compact: false })
    parts.push(`${count(Math.round(cell * row.size))} of ${count(row.size)}`)
  }
  return parts.join(' · ')
}
