import type { GridColumn } from '~/components/data-grid/column-header'

export type Widths = Record<string, number>

export const byColumn = (entries: [string, number][]): Widths =>
  Object.assign(Object.create(null), Object.fromEntries(entries))

export const EMPTY_WIDTHS: Widths = byColumn([])

export interface ColumnWidths {
  fitted: Widths | undefined
  resized: Widths
}

export type ColumnWidthsEvent =
  | { type: 'column-resized'; column: string; width: number }
  | { type: 'column-size-reset'; column: string }

export function resizedWidthsReducer(resized: Widths, event: ColumnWidthsEvent): Widths {
  switch (event.type) {
    case 'column-resized':
      if (Object.hasOwn(resized, event.column) && resized[event.column] === event.width) return resized
      return byColumn([...Object.entries(resized), [event.column, event.width]])
    case 'column-size-reset': {
      if (!Object.hasOwn(resized, event.column)) return resized
      const remaining = Object.entries(resized).filter(([column]) => column !== event.column)
      return remaining.length === 0 ? EMPTY_WIDTHS : byColumn(remaining)
    }
  }
}

export const columnsSignature = (columns: GridColumn[]) =>
  columns.map((column) => `${column.name}:${column.kind}`).join('\0')

const UNTOUCHED = -1

export function sizingReported(
  resized: Widths,
  columns: string[],
  update: Widths | ((widths: Widths) => Widths),
): ColumnWidthsEvent[] {
  const known = [...new Set([...columns, ...Object.keys(resized)])]
  const reported =
    typeof update === 'function' ? update(byColumn(known.map((column) => [column, UNTOUCHED]))) : update
  return [
    ...Object.entries(reported)
      .filter(([, width]) => width !== UNTOUCHED)
      .map(([column, width]): ColumnWidthsEvent => ({ type: 'column-resized', column, width })),
    ...known
      .filter((column) => !Object.hasOwn(reported, column))
      .map((column): ColumnWidthsEvent => ({ type: 'column-size-reset', column })),
  ]
}

const KIND_WIDTHS: Record<GridColumn['kind'], number> = {
  number: 120,
  string: 200,
  boolean: 100,
  date: 130,
  timestamp: 190,
  other: 240,
}

export function columnSizes(
  widths: ColumnWidths,
  layout: { columns: GridColumn[]; hidden: string[]; available: number; rowNumberWidth: number },
): Widths {
  const base = (column: GridColumn) => widths.fitted?.[column.name] ?? KIND_WIDTHS[column.kind]
  const visible = layout.columns.filter((column) => !layout.hidden.includes(column.name))
  const flexible = visible.filter((column) => widths.resized[column.name] === undefined)
  const fixed =
    layout.rowNumberWidth + visible.reduce((sum, column) => sum + (widths.resized[column.name] ?? 0), 0)
  const natural = flexible.reduce((sum, column) => sum + base(column), 0)
  const stretch = natural > 0 ? Math.max(1, (layout.available - fixed) / natural) : 1
  return Object.fromEntries(layout.columns.map((column) => [column.name, Math.floor(base(column) * stretch)]))
}
