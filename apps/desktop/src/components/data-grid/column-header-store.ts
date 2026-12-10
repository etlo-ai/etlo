import type { BrowseResult, ColumnFilter, FilterOp } from '~/lib/engine'
import type { FormatOptions } from '~/lib/format'
import { createStore } from '~/lib/store'

export type GridDeltaTone = 'higher_good' | 'lower_good'

export type GridColumn = BrowseResult['columns'][number] & {
  print?: FormatOptions
  muted?: boolean
  mono?: boolean
  signed?: boolean
  points?: boolean
  deltaTone?: GridDeltaTone
  emptyText?: string
}
export type ColumnKind = GridColumn['kind']

const NULL_OPS: { op: FilterOp; label: string }[] = [
  { op: 'is_null', label: 'Is empty' },
  { op: 'not_null', label: 'Is not empty' },
]

const TEXT_OPS: { op: FilterOp; label: string }[] = [
  { op: 'contains', label: 'Contains' },
  { op: 'not_contains', label: 'Does not contain' },
  { op: 'equals', label: 'Is' },
  { op: 'not_equals', label: 'Is not' },
  { op: 'starts_with', label: 'Starts with' },
  { op: 'ends_with', label: 'Ends with' },
]

const DATE_OPS: { op: FilterOp; label: string }[] = [
  { op: 'on', label: 'On' },
  { op: 'before', label: 'Before' },
  { op: 'after', label: 'After' },
  { op: 'date_between', label: 'Between' },
  ...NULL_OPS,
]

export const FILTER_OPS: Record<ColumnKind, { op: FilterOp; label: string }[]> = {
  number: [
    { op: 'eq', label: 'Equals' },
    { op: 'neq', label: 'Not equal to' },
    { op: 'gt', label: 'Greater than' },
    { op: 'gte', label: 'At least' },
    { op: 'lt', label: 'Less than' },
    { op: 'lte', label: 'At most' },
    { op: 'between', label: 'Between' },
    ...NULL_OPS,
  ],
  date: DATE_OPS,
  timestamp: DATE_OPS,
  boolean: [{ op: 'is_true', label: 'Is true' }, { op: 'is_false', label: 'Is false' }, ...NULL_OPS],
  string: [...TEXT_OPS, ...NULL_OPS],
  other: [...TEXT_OPS, ...NULL_OPS],
}

export const NO_VALUE_OPS: FilterOp[] = ['is_null', 'not_null', 'is_true', 'is_false']
export const RANGE_OPS: FilterOp[] = ['between', 'date_between']

export type FilterInputType = 'number' | 'date' | 'text'

export function filterInputType(kind: ColumnKind): FilterInputType {
  if (kind === 'number') return 'number'
  if (kind === 'date' || kind === 'timestamp') return 'date'
  return 'text'
}

export function filterNeedsValue(op: FilterOp): boolean {
  return !NO_VALUE_OPS.includes(op)
}

export function filterIsRange(op: FilterOp): boolean {
  return RANGE_OPS.includes(op)
}

export interface FilterFormState {
  op: FilterOp
  value: string
  to: string
}

export function isFilterFormComplete(state: FilterFormState): boolean {
  if (!filterNeedsValue(state.op)) return true
  if (state.value === '') return false
  return !filterIsRange(state.op) || state.to !== ''
}

export function buildColumnFilter(column: GridColumn, state: FilterFormState): ColumnFilter | undefined {
  if (!isFilterFormComplete(state)) return undefined
  const needsValue = filterNeedsValue(state.op)
  const isRange = filterIsRange(state.op)
  const parse = (raw: string) => (column.kind === 'number' ? Number(raw) : raw)
  return {
    column: column.name,
    op: state.op,
    ...(needsValue ? { value: parse(state.value) } : {}),
    ...(isRange ? { to: parse(state.to) } : {}),
  }
}

export function createFilterFormStore(column: GridColumn, filter: ColumnFilter | undefined) {
  const initial: FilterFormState = {
    op: filter?.op ?? FILTER_OPS[column.kind][0]?.op ?? 'eq',
    value: filter?.value === undefined ? '' : String(filter.value),
    to: filter?.to === undefined ? '' : String(filter.to),
  }
  return createStore<
    FilterFormState,
    {
      setOp: (op: FilterOp) => void
      setValue: (value: string) => void
      setTo: (to: string) => void
      apply: (onChange: (filter: ColumnFilter | null) => void) => void
    }
  >(
    initial,
    (read, publish) => ({
      setOp: (op) => publish({ ...read(), op }),
      setValue: (value) => publish({ ...read(), value }),
      setTo: (to) => publish({ ...read(), to }),
      apply: (onChange) => {
        const next = buildColumnFilter(column, read())
        if (next) onChange(next)
      },
    }),
    (before, after) => before.op === after.op && before.value === after.value && before.to === after.to,
  )
}

export function createColumnHeaderStore() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    runAndClose: <Value>(action: (value: Value) => void, value: Value) => {
      action(value)
      publish(false)
    },
  }))
}
