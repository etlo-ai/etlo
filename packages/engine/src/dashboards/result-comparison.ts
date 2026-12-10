import type { QueryResult } from '../shared/types.ts'

type Row = Record<string, unknown>

type Column = QueryResult['columns'][number]

interface ColumnValueChange {
  column: string
  before: unknown
  after: unknown
}

interface RenamedColumn {
  before: string
  after: string
}

interface DifferingRow {
  side: 'before' | 'after'
  row: Row
}

export type ResultChange =
  | { kind: 'values'; columns: ColumnValueChange[] }
  | {
      kind: 'rows'
      rowsBefore: number
      rowsAfter: number
      onlyBefore: number
      onlyAfter: number
      differing: DifferingRow[]
    }
  | { kind: 'order' }
  | { kind: 'columns'; added: string[]; removed: string[]; renamed: RenamedColumn[] }

const MAX_DIFFERING_ROWS = 3

const FLOAT_SIGNIFICANT_DIGITS = 9

const FLOAT_TYPES = /^(FLOAT|DOUBLE|REAL)/

type Comparable = (value: unknown) => string

function comparableOf(types: string[]): Comparable {
  const float = types.some((type) => FLOAT_TYPES.test(type))
  return (value) => {
    if (float && typeof value === 'number' && Number.isFinite(value)) {
      return `f:${value.toPrecision(FLOAT_SIGNIFICANT_DIGITS)}`
    }
    if (typeof value === 'bigint') return `n:${value}`
    return `v:${JSON.stringify(value) ?? 'undefined'}`
  }
}

interface SharedColumn {
  name: string
  float: boolean
  comparable: Comparable
}

function sharedColumns(before: QueryResult, after: QueryResult): SharedColumn[] {
  const later = new Map(after.columns.map((column) => [column.name, column.type]))
  return before.columns.flatMap((column) => {
    const laterType = later.get(column.name)
    if (laterType === undefined) return []
    const types = [column.type, laterType]
    return [
      {
        name: column.name,
        float: types.some((type) => FLOAT_TYPES.test(type)),
        comparable: comparableOf(types),
      },
    ]
  })
}

function sameNumber(a: number, b: number, float: boolean): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true
  if (!float || !Number.isFinite(a) || !Number.isFinite(b)) return false
  return a.toPrecision(FLOAT_SIGNIFICANT_DIGITS) === b.toPrecision(FLOAT_SIGNIFICANT_DIGITS)
}

function sameCell(a: unknown, b: unknown, column: SharedColumn): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (typeof a === 'number' && typeof b === 'number') return sameNumber(a, b, column.float)
  if (typeof a !== 'object' && typeof b !== 'object') return false
  return column.comparable(a) === column.comparable(b)
}

function sameRowsInOrder(before: Row[], after: Row[], columns: SharedColumn[]): boolean {
  if (before.length !== after.length) return false
  for (let i = 0; i < before.length; i++) {
    const left = before[i]
    const right = after[i]
    if (!left || !right) return false
    for (const column of columns) {
      if (!sameCell(left[column.name], right[column.name], column)) return false
    }
  }
  return true
}

function rowKey(row: Row, columns: SharedColumn[]) {
  return columns.map((column) => column.comparable(row[column.name])).join('\u0000')
}

function valuesChange(before: Row, after: Row, columns: SharedColumn[]): ResultChange[] {
  const differing = columns
    .filter((column) => !sameCell(before[column.name], after[column.name], column))
    .map((column) => ({ column: column.name, before: before[column.name], after: after[column.name] }))
  return differing.length > 0 ? [{ kind: 'values', columns: differing }] : []
}

function rowsOnlyInKeys(rows: Row[], rowKeys: string[], otherKeys: string[]) {
  const remaining = new Map<string, number>()
  for (const key of otherKeys) remaining.set(key, (remaining.get(key) ?? 0) + 1)
  const unmatched: Row[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const key = rowKeys[i]
    if (!row || key === undefined) continue
    const left = remaining.get(key) ?? 0
    if (left === 0) {
      unmatched.push(row)
    } else {
      remaining.set(key, left - 1)
    }
  }
  return unmatched
}

function alternating(before: Row[], after: Row[], limit: number): DifferingRow[] {
  const picked: DifferingRow[] = []
  for (let index = 0; picked.length < limit && index < Math.max(before.length, after.length); index++) {
    const earlier = before[index]
    const later = after[index]
    if (earlier) picked.push({ side: 'before', row: earlier })
    if (later && picked.length < limit) picked.push({ side: 'after', row: later })
  }
  return picked
}

function rowsChange(before: QueryResult, after: QueryResult, columns: SharedColumn[]): ResultChange[] {
  if (sameRowsInOrder(before.rows, after.rows, columns)) return []
  const beforeKeys = before.rows.map((row) => rowKey(row, columns))
  const afterKeys = after.rows.map((row) => rowKey(row, columns))
  const onlyBefore = rowsOnlyInKeys(before.rows, beforeKeys, afterKeys)
  const onlyAfter = rowsOnlyInKeys(after.rows, afterKeys, beforeKeys)
  if (onlyBefore.length === 0 && onlyAfter.length === 0) return [{ kind: 'order' }]
  return [
    {
      kind: 'rows',
      rowsBefore: before.rows.length,
      rowsAfter: after.rows.length,
      onlyBefore: onlyBefore.length,
      onlyAfter: onlyAfter.length,
      differing: alternating(onlyBefore, onlyAfter, MAX_DIFFERING_ROWS),
    },
  ]
}

function holdSameValues(before: QueryResult, after: QueryResult, earlier: Column, later: Column) {
  if (before.rows.length !== after.rows.length) return false
  const comparable = comparableOf([earlier.type, later.type])
  return before.rows.every(
    (row, index) => comparable(row[earlier.name]) === comparable(after.rows[index]?.[later.name]),
  )
}

function columnsChange(before: QueryResult, after: QueryResult): ResultChange[] {
  const earlierNames = new Set(before.columns.map((column) => column.name))
  const laterNames = new Set(after.columns.map((column) => column.name))
  const renamed: RenamedColumn[] = []
  before.columns.forEach((earlier, index) => {
    const later = after.columns[index]
    if (!later || laterNames.has(earlier.name) || earlierNames.has(later.name)) return
    if (holdSameValues(before, after, earlier, later)) {
      renamed.push({ before: earlier.name, after: later.name })
    }
  })
  const renamedBefore = new Set(renamed.map((column) => column.before))
  const renamedAfter = new Set(renamed.map((column) => column.after))
  const removed = [...earlierNames].filter((name) => !laterNames.has(name) && !renamedBefore.has(name))
  const added = [...laterNames].filter((name) => !earlierNames.has(name) && !renamedAfter.has(name))
  if (added.length === 0 && removed.length === 0 && renamed.length === 0) return []
  return [{ kind: 'columns', added, removed, renamed }]
}

function rowChanges(before: QueryResult, after: QueryResult, columns: SharedColumn[]): ResultChange[] {
  const [earlier] = before.rows
  const [later] = after.rows
  if (before.rows.length === 1 && after.rows.length === 1 && earlier && later) {
    return valuesChange(earlier, later, columns)
  }
  return rowsChange(before, after, columns)
}

export function compareResults(before: QueryResult, after: QueryResult): ResultChange[] {
  if (before === after) return []
  return [...columnsChange(before, after), ...rowChanges(before, after, sharedColumns(before, after))]
}
