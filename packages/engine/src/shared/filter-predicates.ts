import type { QueryParam } from './query-params.ts'

export type SelectItemValue = string | null

export interface SelectExcludeValue {
  exclude: SelectItemValue[]
}

export const TEXT_VALUE_OPS = ['is', 'is_not', 'contains', 'does_not_contain', 'starts_with'] as const
export const NUMBER_VALUE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const
export const UNARY_FILTER_OPS = ['is_empty', 'is_not_empty'] as const
export const TEXT_FILTER_OPS = [...TEXT_VALUE_OPS, ...UNARY_FILTER_OPS] as const
export const NUMBER_FILTER_OPS = [...NUMBER_VALUE_OPS, 'between', ...UNARY_FILTER_OPS] as const

export type TextValueOp = (typeof TEXT_VALUE_OPS)[number]
export type NumberValueOp = (typeof NUMBER_VALUE_OPS)[number]
export type UnaryFilterOp = (typeof UNARY_FILTER_OPS)[number]
export type TextFilterOp = (typeof TEXT_FILTER_OPS)[number]
export type NumberFilterOp = (typeof NUMBER_FILTER_OPS)[number]
export type FilterOperator = TextFilterOp | NumberFilterOp

type UnaryFilterValue = { op: 'is_empty' } | { op: 'is_not_empty' }

export type TextFilterValue = { op: TextValueOp; value: string } | UnaryFilterValue

export type NumberFilterValue =
  | { op: NumberValueOp; value: number }
  | { op: 'between'; min: number | null; max: number | null }
  | UnaryFilterValue

export type FilterConditionValue = TextFilterValue | NumberFilterValue

export type FilterScalar = QueryParam

export type FilterPredicate =
  | { kind: 'in'; values: readonly (FilterScalar | null)[]; preferIn?: boolean }
  | { kind: 'exclude'; values: readonly (FilterScalar | null)[]; preferIn?: boolean }
  | { kind: 'text'; op: TextValueOp; value: string }
  | { kind: 'number'; op: NumberValueOp; value: number }
  | { kind: 'between'; min: number | null; max: number | null }
  | { kind: 'is_empty' }
  | { kind: 'is_not_empty' }

export function isSelectExcludeValue(value: unknown): value is SelectExcludeValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { exclude?: unknown }).exclude)
  )
}

export function isFilterCondition(value: unknown): value is FilterConditionValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { op?: unknown }).op === 'string'
  )
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function splitNulls(values: readonly (FilterScalar | null)[]): {
  nonNull: FilterScalar[]
  hasNull: boolean
} {
  const nonNull: FilterScalar[] = []
  let hasNull = false
  for (const item of values) {
    if (item === null) hasNull = true
    else nonNull.push(item)
  }
  return { nonNull, hasNull }
}

function compileIncludePredicate(
  columnExpr: string,
  values: readonly (FilterScalar | null)[],
  preferIn: boolean,
  bind: (value: QueryParam) => string,
): string {
  const { nonNull, hasNull } = splitNulls(values)
  const [first] = nonNull
  if (first === undefined) return hasNull ? `${columnExpr} IS NULL` : 'FALSE'
  const match =
    nonNull.length === 1 && !preferIn
      ? `${columnExpr} = ${bind(first)}`
      : `${columnExpr} IN (${nonNull.map(bind).join(', ')})`
  return hasNull ? `(${match} OR ${columnExpr} IS NULL)` : match
}

function compileExcludePredicate(
  columnExpr: string,
  values: readonly (FilterScalar | null)[],
  preferIn: boolean,
  bind: (value: QueryParam) => string,
): string {
  const { nonNull, hasNull } = splitNulls(values)
  const [first] = nonNull
  if (first === undefined) return hasNull ? `${columnExpr} IS NOT NULL` : 'TRUE'
  const mismatch =
    nonNull.length === 1 && !preferIn
      ? `${columnExpr} <> ${bind(first)}`
      : `${columnExpr} NOT IN (${nonNull.map(bind).join(', ')})`
  return hasNull ? `(${columnExpr} IS NOT NULL AND ${mismatch})` : `(${columnExpr} IS NULL OR ${mismatch})`
}

function compileTextPredicate(
  columnExpr: string,
  op: TextValueOp,
  value: string,
  bind: (value: QueryParam) => string,
): string {
  switch (op) {
    case 'is':
      return `${columnExpr} = ${bind(value)}`
    case 'is_not':
      return `(${columnExpr} IS NULL OR ${columnExpr} <> ${bind(value)})`
    case 'contains':
      return `${columnExpr} ILIKE ${bind(`%${escapeLikePattern(value)}%`)} ESCAPE '\\'`
    case 'does_not_contain':
      return `(${columnExpr} IS NULL OR ${columnExpr} NOT ILIKE ${bind(`%${escapeLikePattern(value)}%`)} ESCAPE '\\')`
    case 'starts_with':
      return `${columnExpr} ILIKE ${bind(`${escapeLikePattern(value)}%`)} ESCAPE '\\'`
    default:
      throw new Error(`Unknown text filter operator "${String(op)}"`)
  }
}

const NUMBER_COMPARISON_SQL: Record<Exclude<NumberValueOp, 'neq'>, string> = {
  eq: '=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
}

function compileNumberPredicate(
  columnExpr: string,
  op: NumberValueOp,
  value: number,
  bind: (value: QueryParam) => string,
): string {
  if (op === 'neq') return `(${columnExpr} IS NULL OR ${columnExpr} <> ${bind(value)})`
  if (!Object.hasOwn(NUMBER_COMPARISON_SQL, op)) {
    throw new Error(`Unknown number filter operator "${String(op)}"`)
  }
  return `${columnExpr} ${NUMBER_COMPARISON_SQL[op]} ${bind(value)}`
}

function compileBetweenPredicate(
  columnExpr: string,
  min: number | null,
  max: number | null,
  bind: (value: QueryParam) => string,
): string {
  if (min !== null && max !== null) {
    return `(${columnExpr} >= ${bind(min)} AND ${columnExpr} <= ${bind(max)})`
  }
  if (min !== null) return `${columnExpr} >= ${bind(min)}`
  if (max !== null) return `${columnExpr} <= ${bind(max)}`
  return 'TRUE'
}

export function compileFilterPredicate(
  columnExpr: string,
  predicate: FilterPredicate,
  bind: (value: QueryParam) => string,
): string {
  switch (predicate.kind) {
    case 'in':
      return compileIncludePredicate(columnExpr, predicate.values, predicate.preferIn === true, bind)
    case 'exclude':
      return compileExcludePredicate(columnExpr, predicate.values, predicate.preferIn === true, bind)
    case 'text':
      return compileTextPredicate(columnExpr, predicate.op, predicate.value, bind)
    case 'number':
      return compileNumberPredicate(columnExpr, predicate.op, predicate.value, bind)
    case 'between':
      return compileBetweenPredicate(columnExpr, predicate.min, predicate.max, bind)
    case 'is_empty':
      return `${columnExpr} IS NULL`
    case 'is_not_empty':
      return `${columnExpr} IS NOT NULL`
    default:
      throw new Error(`Unknown filter predicate kind "${String((predicate as { kind?: unknown }).kind)}"`)
  }
}

function structuredConditionToPredicate(
  filterType: 'select' | 'text' | 'number' | 'date_range' | 'grain',
  value: FilterConditionValue,
): FilterPredicate | null {
  if (value.op === 'is_empty') return { kind: 'is_empty' }
  if (value.op === 'is_not_empty') return { kind: 'is_not_empty' }
  if (value.op === 'between') {
    return value.min === null && value.max === null
      ? null
      : { kind: 'between', min: value.min, max: value.max }
  }
  if (filterType === 'number') {
    return { kind: 'number', op: value.op as NumberValueOp, value: Number(value.value) }
  }
  const text = String(value.value)
  return text === '' ? null : { kind: 'text', op: value.op as TextValueOp, value: text }
}

export function conditionToPredicate(
  filterType: 'select' | 'text' | 'number' | 'date_range' | 'grain',
  multiple: boolean,
  value: unknown,
): FilterPredicate | null {
  if (value === undefined || value === null || value === '') return null
  if (isSelectExcludeValue(value)) {
    return value.exclude.length > 0 ? { kind: 'exclude', values: value.exclude, preferIn: multiple } : null
  }
  if (isFilterCondition(value)) return structuredConditionToPredicate(filterType, value)
  const rawList = Array.isArray(value) ? value : [value]
  if (rawList.length === 0) return null
  const values: (FilterScalar | null)[] = rawList.map((item) =>
    item === null ? null : filterType === 'number' ? Number(item) : String(item),
  )
  return { kind: 'in', values, preferIn: multiple }
}
