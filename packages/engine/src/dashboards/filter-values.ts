import { z } from 'zod'
import { GRAINS, parseDay, parsePeriod, type Grain } from '@etlo/calendar'
import {
  isFilterCondition,
  isSelectExcludeValue,
  NUMBER_VALUE_OPS,
  TEXT_VALUE_OPS,
  UNARY_FILTER_OPS,
  type NumberFilterValue,
  type NumberValueOp,
  type SelectItemValue,
  type TextFilterValue,
  type TextValueOp,
  type UnaryFilterOp,
} from '../shared/filter-predicates.ts'
import type { DashboardFilter, FilterValue } from '../shared/types.ts'
import { checkFilterDefinitions, followsProblem } from './filter-problems.ts'

const GRAIN_VALUES: readonly string[] = [...GRAINS, 'auto']
const MAX_TEXT = 500
const MAX_VALUES = 100

export type FilterValues = Record<string, FilterValue | undefined>

const selectItemSchema = z.union([z.string(), z.null()])
const selectExcludeSchema = z.object({ exclude: z.array(selectItemSchema) }).strict()
const textConditionSchema = z.object({ op: z.enum(TEXT_VALUE_OPS), value: z.string() }).strict()
const numberConditionSchema = z.object({ op: z.enum(NUMBER_VALUE_OPS), value: z.number() }).strict()
const betweenConditionSchema = z
  .object({ op: z.literal('between'), min: z.number().nullable(), max: z.number().nullable() })
  .strict()
const unaryConditionSchema = z.object({ op: z.enum(UNARY_FILTER_OPS) }).strict()

export const filterValuesSchema = z.record(
  z.string(),
  z
    .union([
      z.string(),
      z.number(),
      z.array(selectItemSchema),
      selectExcludeSchema,
      textConditionSchema,
      numberConditionSchema,
      betweenConditionSchema,
      unaryConditionSchema,
      z.null(),
    ])
    .optional(),
) satisfies z.ZodType<FilterValues>

function normalizeSelectItems(
  rawItems: readonly unknown[],
  fail: (message: string) => never,
): SelectItemValue[] {
  const seen = new Set<SelectItemValue>()
  const list: SelectItemValue[] = []
  for (const item of rawItems) {
    let normalized: SelectItemValue
    if (item === null) normalized = null
    else if (typeof item === 'string' || typeof item === 'number') normalized = String(item)
    else fail('values must be strings or null')
    if (normalized !== null && normalized.length > MAX_TEXT) fail('value is too long')
    if (seen.has(normalized)) continue
    seen.add(normalized)
    list.push(normalized)
    if (list.length > MAX_VALUES) fail(`at most ${MAX_VALUES} values`)
  }
  return list
}

function normalizeSelectExclude(
  filter: DashboardFilter,
  raw: Record<string, unknown>,
  fail: (message: string) => never,
): FilterValue {
  const keys = Object.keys(raw)
  if (keys.length !== 1 || !isSelectExcludeValue(raw)) {
    fail('expected a value, list of values, or { exclude: [...] }')
  }
  const list = normalizeSelectItems(raw.exclude, fail)
  if (list.length === 0) return null
  if (!filter.multiple && list.length > 1) {
    fail('only one value allowed (set multiple: true to allow several)')
  }
  return { exclude: list }
}

function normalizeSelectValue(
  filter: DashboardFilter,
  raw: unknown,
  fail: (message: string) => never,
): FilterValue {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return normalizeSelectExclude(filter, raw as Record<string, unknown>, fail)
  }
  const list = normalizeSelectItems(Array.isArray(raw) ? raw : [raw], fail)
  if (list.length === 0) return null
  if (filter.multiple) return list
  if (list.length > 1) fail('only one value allowed (set multiple: true to allow several)')
  const [only] = list
  if (only === undefined) return null
  return only === null ? [null] : only
}

function parseFiniteNumber(raw: unknown, fail: (message: string) => never): number {
  const number =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(number)) fail(`"${String(raw)}" is not a number`)
  return number
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(obj)
  return keys.length === allowed.length && allowed.every((key) => Object.hasOwn(obj, key))
}

function normalizeUnaryCondition(
  raw: Record<string, unknown>,
  op: UnaryFilterOp,
  fail: (message: string) => never,
): { op: UnaryFilterOp } {
  if (!hasOnlyKeys(raw, ['op'])) fail(`operator "${op}" takes no value`)
  return { op }
}

function normalizeBetweenCondition(
  raw: Record<string, unknown>,
  fail: (message: string) => never,
): NumberFilterValue | null {
  if (!hasOnlyKeys(raw, ['op', 'min', 'max'])) fail('between expects { op: "between", min, max }')
  const min = raw.min === null ? null : parseFiniteNumber(raw.min, fail)
  const max = raw.max === null ? null : parseFiniteNumber(raw.max, fail)
  if (min === null && max === null) return null
  if (min !== null && max !== null && min > max) {
    fail(`between min (${min}) cannot be greater than max (${max})`)
  }
  return { op: 'between', min, max }
}

function normalizeNumberCondition(
  raw: Record<string, unknown>,
  fail: (message: string) => never,
): NumberFilterValue | null {
  const op = raw.op
  if (typeof op !== 'string') fail('expected a number or operator condition')
  if ((UNARY_FILTER_OPS as readonly string[]).includes(op)) {
    return normalizeUnaryCondition(raw, op as UnaryFilterOp, fail)
  }
  if (op === 'between') return normalizeBetweenCondition(raw, fail)
  if (!(NUMBER_VALUE_OPS as readonly string[]).includes(op)) {
    fail(`unknown number operator "${op}"`)
  }
  if (!hasOnlyKeys(raw, ['op', 'value'])) fail(`operator "${op}" expects { op, value }`)
  return { op: op as NumberValueOp, value: parseFiniteNumber(raw.value, fail) }
}

function normalizeNumberValue(raw: unknown, fail: (message: string) => never): FilterValue {
  if (isPlainObject(raw)) return normalizeNumberCondition(raw, fail)
  return parseFiniteNumber(raw, fail)
}

function normalizeTextScalar(raw: unknown, fail: (message: string) => never): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return fail('expected text')
  const text = String(raw)
  if (text.length > MAX_TEXT) fail('value is too long')
  return text
}

function normalizeTextCondition(
  raw: Record<string, unknown>,
  fail: (message: string) => never,
): TextFilterValue | null {
  const op = raw.op
  if (typeof op !== 'string') fail('expected text or operator condition')
  if ((UNARY_FILTER_OPS as readonly string[]).includes(op)) {
    return normalizeUnaryCondition(raw, op as UnaryFilterOp, fail)
  }
  if (!(TEXT_VALUE_OPS as readonly string[]).includes(op)) {
    fail(`unknown text operator "${op}"`)
  }
  if (!hasOnlyKeys(raw, ['op', 'value'])) fail(`operator "${op}" expects { op, value }`)
  const text = normalizeTextScalar(raw.value, fail)
  return text === '' ? null : { op: op as TextValueOp, value: text }
}

function normalizeTextValue(raw: unknown, fail: (message: string) => never): FilterValue {
  if (isPlainObject(raw)) return normalizeTextCondition(raw, fail)
  return normalizeTextScalar(raw, fail)
}

function normalizeDateRangeValue(raw: unknown, fail: (message: string) => never): string {
  if (typeof raw !== 'string') return fail('expected a date preset or a range like 2026-01-01..2026-03-31')
  const parsed = parsePeriod(raw)
  if (parsed.kind === 'problem') fail(parsed.problem)
  return raw
}

export function normalizeFilterValue(filter: DashboardFilter, raw: unknown): FilterValue {
  const fail = (message: string): never => {
    throw new Error(`Filter "${filter.id}": ${message}`)
  }
  if (raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0)) return null
  switch (filter.type) {
    case 'date_range':
      return normalizeDateRangeValue(raw, fail)
    case 'select':
      return normalizeSelectValue(filter, raw, fail)
    case 'text':
      return normalizeTextValue(raw, fail)
    case 'number':
      return normalizeNumberValue(raw, fail)
    case 'grain': {
      if (typeof raw !== 'string' || !GRAIN_VALUES.includes(raw)) {
        return fail(`"${String(raw)}" isn't a grain (${GRAIN_VALUES.join(', ')})`)
      }
      return raw
    }
  }
  return fail(`unknown type "${(filter as DashboardFilter).type}"`)
}

function followedDateFilter(grain: DashboardFilter, filters: DashboardFilter[]): DashboardFilter | null {
  const problem = followsProblem(grain, filters)
  if (problem !== null) throw new Error(`Filter "${grain.id}": ${problem}`)
  if (grain.follows !== undefined) return filters.find((filter) => filter.id === grain.follows) ?? null
  return filters.find((filter) => filter.type === 'date_range') ?? null
}

export type GrainChoice = { kind: 'fixed'; grain: Grain } | { kind: 'auto'; follows: DashboardFilter | null }

export function grainChoice(
  grain: DashboardFilter,
  filters: DashboardFilter[],
  value: FilterValue,
): GrainChoice {
  const chosen = normalizeFilterValue(grain, value)
  if (chosen !== 'auto') return { kind: 'fixed', grain: chosen as Grain }
  return { kind: 'auto', follows: followedDateFilter(grain, filters) }
}

export const filterDefault = (filter: DashboardFilter) => normalizeFilterValue(filter, filter.default)

function givenFilterValues(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Filter values must be an object of { [filterId]: value }')
  }
  return raw as Record<string, unknown>
}

export function normalizeFilterValues(filters: DashboardFilter[], raw: unknown): FilterValues {
  const given = givenFilterValues(raw)
  const values: FilterValues = {}
  for (const filter of filters) {
    if (Object.hasOwn(given, filter.id)) values[filter.id] = normalizeFilterValue(filter, given[filter.id])
  }
  return values
}

export interface FilterValuesRead {
  values: FilterValues
  problems: Record<string, string>
}

export function readFilterValues(filters: DashboardFilter[], given: FilterValues = {}): FilterValuesRead {
  const values: FilterValues = {}
  const problems: Record<string, string> = {}
  for (const filter of filters) {
    const chosen = Object.hasOwn(given, filter.id)
    try {
      const value = normalizeFilterValue(filter, chosen ? given[filter.id] : filter.default)
      if (chosen) values[filter.id] = value
    } catch (error) {
      problems[filter.id] = (error as Error).message
      if (chosen) values[filter.id] = given[filter.id]
    }
  }
  return { values, problems }
}

function isEmptyCondition(value: TextFilterValue | NumberFilterValue): boolean {
  if (value.op === 'is_empty' || value.op === 'is_not_empty') return false
  if (value.op === 'between') return value.min === null && value.max === null
  return value.value === ''
}

export function isEmptyFilterValue(filter: DashboardFilter, value: FilterValue | undefined) {
  if (value === undefined || value === null) return true
  if (Array.isArray(value)) return value.length === 0
  if (isSelectExcludeValue(value)) return value.exclude.length === 0
  if (isFilterCondition(value)) return isEmptyCondition(value)
  return filter.type === 'date_range' && value === 'all_time'
}

const parsedAnalysisDay = parseDay('2026-01-31')
if (!parsedAnalysisDay) throw new Error('Invalid ANALYSIS_DAY literal')
export const ANALYSIS_DAY = parsedAnalysisDay

export function dummyFilterValues(filters: DashboardFilter[] | undefined): FilterValues {
  const values: FilterValues = {}
  for (const filter of filters ?? []) values[filter.id] = dummyFilterValue(filter)
  return values
}

function dummyFilterValue(filter: DashboardFilter): FilterValue {
  switch (filter.type) {
    case 'date_range':
      return 'last_30_days'
    case 'grain':
      return 'month'
    case 'number':
      return 0
    case 'text':
      return '_'
    case 'select':
      return filter.multiple ? ['_'] : '_'
  }
}

export function filterDefinitionProblems(filters: unknown): string[] {
  return checkFilterDefinitions(filters, normalizeFilterValue)
}
