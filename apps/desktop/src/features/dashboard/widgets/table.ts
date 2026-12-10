import { type CellRange } from '~/features/dashboard/widgets/cells'
import { asArray, type Result } from '~/features/dashboard/widgets/chart-series'
import { dateLabel } from '~/features/dashboard/filters/grain'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import { parseSparklineValues } from '~/features/dashboard/widgets/table-sparkline'
import type { CellRule, CellTone, ColumnKind, TableStyle, TableTotal, WidgetDef } from '~/lib/engine'
import { bytesLabel, decimalScale, formatValue, humanize } from '~/lib/format'

export type TableTotalKind = Exclude<TableTotal, 'none'>

export interface TableTotalCell {
  value: number
  kind: TableTotalKind
}

export interface TableColumn {
  name: string
  label: string
  kind: ColumnKind
  type: string
  print: PrintStyle
  style: TableStyle | undefined
  total: TableTotal | undefined
  rules: CellRule[] | undefined
  range: CellRange | null
}

export function tableColumns(widget: WidgetDef, result: Result): TableColumn[] {
  const formatted = new Set(asArray(widget.y))
  const configs = widget.columns ?? {}
  const shown = widget.visible
    ? widget.visible.flatMap((name) => result.columns.filter((column) => column.name === name))
    : result.columns
  const rows = result.rows
  return shown.map((column) => {
    const config = configs[column.name]
    const style = config?.style
    const print = printStyle(widget, column.name, { inherit: formatted.has(column.name) })
    return {
      name: column.name,
      label: config?.label ?? humanize(column.name),
      kind: column.kind,
      type: column.type,
      print: { ...print, decimals: print.decimals ?? decimalScale(column.type) },
      style,
      total: config?.total,
      rules: config?.rules,
      range: style === 'heat' || style === 'bar' ? columnRange(rows, column.name) : null,
    }
  })
}

function columnRange(rows: readonly Record<string, unknown>[], name: string): CellRange | null {
  let min = Infinity
  let max = -Infinity
  let found = false
  for (let i = 0; i < rows.length; i++) {
    const value = rows[i]?.[name]
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value < min) min = value
      if (value > max) max = value
      found = true
    }
  }
  return found ? { min, max } : null
}

const HTTP_URL = /^https?:\/\/\S+$/i

const TABLE_SEARCH_MIN_ROWS = 10

export function canSearchTable(rowCount: number): boolean {
  return rowCount > TABLE_SEARCH_MIN_ROWS
}

export function isEmptyCell(value: unknown): value is null | undefined {
  return value === null || value === undefined
}

export function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && HTTP_URL.test(value.trim())
}

export function tableCellText(column: TableColumn, value: unknown, currency: string | undefined) {
  if (column.style === 'sparkline') {
    const parsed = parseSparklineValues(value)
    if (parsed !== null) return parsed.join(', ')
  }
  if (column.type === 'BLOB' && typeof value === 'string') return bytesLabel(value)
  return dateLabel(value) ?? formatValue(value, { ...column.print, currency })
}

export function filterTableRows<Row extends Record<string, unknown>>(
  rows: readonly Row[],
  columns: readonly TableColumn[],
  query: string,
  currency: string | undefined,
): readonly Row[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return rows
  return rows.filter((row) =>
    columns.some((column) => {
      const value = row[column.name]
      if (isEmptyCell(value)) return false
      if (tableCellText(column, value, currency).toLowerCase().includes(needle)) return true
      return String(value).toLowerCase().includes(needle)
    }),
  )
}

export function effectiveTableTotal(column: Pick<TableColumn, 'kind' | 'total' | 'print'>): TableTotal {
  if (column.kind !== 'number') return 'none'
  if (column.total !== undefined) return column.total
  if (column.print.format === 'percent') return 'none'
  return 'sum'
}

function aggregateTotal(kind: TableTotalKind, sum: number, min: number, max: number, count: number): number {
  switch (kind) {
    case 'sum':
      return sum
    case 'avg':
      return sum / count
    case 'min':
      return min
    case 'max':
      return max
    case 'count':
      return count
  }
}

function columnTotal(rows: readonly Record<string, unknown>[], column: TableColumn): TableTotalCell | null {
  const kind = effectiveTableTotal(column)
  if (kind === 'none') return null
  let sum = 0
  let min = Infinity
  let max = -Infinity
  let count = 0
  for (let r = 0; r < rows.length; r++) {
    const value = rows[r]?.[column.name]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    sum += value
    if (value < min) min = value
    if (value > max) max = value
    count++
  }
  if (count === 0 && kind !== 'count') return null
  return { value: aggregateTotal(kind, sum, min, max, count), kind }
}

export function tableTotals(
  result: { rows: readonly Record<string, unknown>[] },
  columns: readonly TableColumn[],
): (TableTotalCell | null)[] {
  return columns.map((column) => columnTotal(result.rows, column))
}

export function tableTotalText(
  column: TableColumn,
  cell: TableTotalCell,
  currency: string | undefined,
): string {
  if (cell.kind === 'count') return formatValue(cell.value, { format: 'number', decimals: 0 })
  return tableCellText(column, cell.value, currency)
}

export function totalsLabelColumn(totals: readonly (TableTotalCell | null)[]): number {
  return totals.indexOf(null)
}

export interface TableSort {
  column: string
  direction: 'asc' | 'desc'
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

function compareCells(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return collator.compare(String(a), String(b))
}

const isEmpty = (value: unknown) => value === null || value === undefined || value === ''

function compareBySort(a: Record<string, unknown>, b: Record<string, unknown>, sort: TableSort): number {
  const x = a[sort.column]
  const y = b[sort.column]
  if (isEmpty(x) || isEmpty(y)) return Number(isEmpty(x)) - Number(isEmpty(y))
  const sign = sort.direction === 'asc' ? 1 : -1
  return sign * compareCells(x, y)
}

function isSortList(sort: TableSort | readonly TableSort[]): sort is readonly TableSort[] {
  return Array.isArray(sort)
}

function normalizeSorts(sort: TableSort | readonly TableSort[] | null): readonly TableSort[] {
  if (sort === null) return []
  return isSortList(sort) ? sort : [sort]
}

export function sortRows<Row extends Record<string, unknown>>(
  rows: readonly Row[],
  sort: TableSort | readonly TableSort[] | null,
): readonly Row[] {
  const sorts = normalizeSorts(sort)
  if (sorts.length === 0) return rows
  return [...rows].sort((a, b) => {
    for (const current of sorts) {
      const diff = compareBySort(a, b, current)
      if (diff !== 0) return diff
    }
    return 0
  })
}

export function nextSort(current: TableSort | null, column: string, kind: ColumnKind): TableSort | null {
  const first = kind === 'number' ? 'desc' : 'asc'
  if (current?.column !== column) return { column, direction: first }
  if (current.direction === first) return { column, direction: first === 'asc' ? 'desc' : 'asc' }
  return null
}

export function nextSorts(
  current: readonly TableSort[],
  column: string,
  kind: ColumnKind,
  multi: boolean,
): TableSort[] {
  if (!multi) {
    const single = current.length === 1 ? (current[0] ?? null) : null
    const next = nextSort(single, column, kind)
    return next ? [next] : []
  }
  const index = current.findIndex((item) => item.column === column)
  const existing = current[index]
  if (!existing) return [...current, { column, direction: kind === 'number' ? 'desc' : 'asc' }]
  const updated = nextSort(existing, column, kind)
  if (updated === null) return current.filter((_, i) => i !== index)
  return current.map((item, i) => (i === index ? updated : item))
}

export function cellTone(value: unknown, rules: readonly CellRule[] | undefined): CellTone | null {
  if (typeof value !== 'number' || !rules) return null
  const match = rules.find(
    (rule) =>
      (rule.below === undefined || value < rule.below) && (rule.above === undefined || value > rule.above),
  )
  return match?.tone ?? null
}

export interface TablePage {
  page: number
  pages: number
  from: number
  to: number
}

export const DEFAULT_PAGE_SIZE = 50

export function tablePage(total: number, page: number, pageSize: number | undefined): TablePage {
  if (total === 0) return { page: 1, pages: 1, from: 0, to: 0 }
  const size = pageSize ?? DEFAULT_PAGE_SIZE
  const pages = Math.ceil(total / size)
  const current = Math.min(Math.max(1, page), pages)
  return { page: current, pages, from: (current - 1) * size, to: Math.min(total, current * size) }
}

export function barLevel(value: unknown, range: CellRange | null) {
  if (typeof value !== 'number' || range === null || range.max <= 0) return null
  return Math.max(0, value) / range.max
}
