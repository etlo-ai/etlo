import { MONDAY, autoGrain, type ComparisonKind, type Day, type Grain, type Weekday } from '@etlo/calendar'
import { LOCAL_DAY_START, LOCAL_TIME, LOCAL_WEEK_START } from '../db/local-time.ts'
import {
  compileFilterPredicate,
  conditionToPredicate,
  isFilterCondition,
  type FilterPredicate,
} from '../shared/filter-predicates.ts'
import {
  periodValue,
  resolvePeriodRange,
  type DayRange,
  type PeriodLookback,
} from '../shared/period-bounds.ts'
import type { QueryParam, QueryParams } from '../shared/query-params.ts'
import type { Comparison, DashboardFilter, FilterValue } from '../shared/types.ts'
import { FILTER_ID, scanFilterPlaceholders, splitPlaceholderInner } from './filter-problems.ts'
import {
  ANALYSIS_DAY,
  dummyFilterValues,
  filterDefault,
  filterDefinitionProblems,
  filterValuesSchema,
  grainChoice,
  isEmptyFilterValue,
  normalizeFilterValue,
  normalizeFilterValues,
  readFilterValues,
  type FilterValues,
  type GrainChoice,
} from './filter-values.ts'

export {
  ANALYSIS_DAY,
  dummyFilterValues,
  filterDefault,
  filterDefinitionProblems,
  filterValuesSchema,
  grainChoice,
  normalizeFilterValues,
  readFilterValues,
  scanFilterPlaceholders,
  type FilterValues,
  type GrainChoice,
}

const COMPARISON_KINDS: readonly ComparisonKind[] = ['previous', 'year_ago']

export interface BreakdownBinding {
  column: string | null
  sql: string
}

export interface CompileOptions {
  breakdown?: BreakdownBinding
  grainSql?: string
  paramStart?: number
  periodAs?: ComparisonKind
  periodLookback?: PeriodLookback
  unclippedComparison?: boolean
  periodFilterId?: string
  weekStart?: Weekday
}

export interface CompiledQuery {
  sql: string
  params: QueryParams
  exec?: { sql: string; params: QueryParams }
  filters: string[]
  dateFilter?: string | null
  grain: Grain | null
  grainFilter: string | null
  grainColumn: string | null
  comparison: Comparison | null
  breakdown: string | null
  boundsByPlaceholder: Map<string, DayRange | Grain>
}

export function emptyQuery(sql: string): CompiledQuery {
  return {
    sql,
    params: {},
    filters: [],
    grain: null,
    grainFilter: null,
    grainColumn: null,
    comparison: null,
    breakdown: null,
    boundsByPlaceholder: new Map(),
  }
}

const SEGMENT = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*|"[^"\u0000]+")`
const COLUMN = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT}){0,3}$`)
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

interface FilterPlaceholder {
  kind: 'filter'
  start: number
  end: number
  filter: DashboardFilter
  column: string | null
  comparison: ComparisonKind | null
}

interface BreakdownPlaceholder {
  kind: 'breakdown'
  start: number
  end: number
}

type Placeholder = FilterPlaceholder | BreakdownPlaceholder

function parseBreakdownPlaceholder(
  start: number,
  end: number,
  column: string | null,
  kind: string | null,
  breakdown: BreakdownBinding | undefined,
): BreakdownPlaceholder {
  if (column !== null || kind !== null) {
    throw new Error('{{breakdown}} takes no column or comparison; list allowed columns in breakdowns')
  }
  if (!breakdown) {
    throw new Error(
      '{{breakdown}} needs a breakdowns list on the widget; declare breakdowns or remove {{breakdown}}',
    )
  }
  return { kind: 'breakdown', start, end }
}

function predicateFromFilterValue(filter: DashboardFilter, value: FilterValue): FilterPredicate {
  const predicate = conditionToPredicate(filter.type, Boolean(filter.multiple), value)
  if (predicate === null) throw new Error(`Filter "${filter.id}" has no value`)
  return predicate
}

function parsePlaceholder(
  inner: string,
  start: number,
  end: number,
  filters: Map<string, DashboardFilter>,
  breakdown?: BreakdownBinding,
): Placeholder {
  const { id, kind, column } = splitPlaceholderInner(inner)
  if (!FILTER_ID.test(id)) {
    throw new Error(`Invalid placeholder {{${inner}}}: expected {{filter_id}} or {{filter_id: column}}`)
  }
  const filter = filters.get(id)
  if (!filter) {
    if (id === 'breakdown') return parseBreakdownPlaceholder(start, end, column, kind, breakdown)
    const known = [...filters.keys()]
    throw new Error(
      `Unknown filter "${id}" in {{${inner.trim()}}}. ${
        known.length > 0
          ? `This dashboard's filters are: ${known.join(', ')}`
          : "Add it to the dashboard's filters first"
      }`,
    )
  }
  if (column !== null && !COLUMN.test(column)) {
    throw new Error(
      `Invalid column "${column}" in {{${inner.trim()}}}: use a column name such as closed_at or d.closed_at`,
    )
  }
  const comparison = kind === null ? null : parseComparison(kind, filter, column, inner.trim())
  return { kind: 'filter', start, end, filter, column, comparison }
}

function parsePlaceholders(
  text: string,
  filters: Map<string, DashboardFilter>,
  breakdown?: BreakdownBinding,
): Placeholder[] {
  const found: Placeholder[] = []
  for (const match of text.matchAll(PLACEHOLDER)) {
    const inner = match[1]
    if (inner === undefined) continue
    found.push(parsePlaceholder(inner, match.index, match.index + match[0].length, filters, breakdown))
  }
  return found
}

function parseComparison(kind: string, filter: DashboardFilter, column: string | null, inner: string) {
  if (filter.type !== 'date_range') {
    throw new Error(
      `Filter "${filter.id}" is a ${filter.type} filter; only date_range filters have comparison periods ({{${inner}}})`,
    )
  }
  if (!COMPARISON_KINDS.includes(kind as ComparisonKind)) {
    const col = column ?? 'created_at'
    throw new Error(
      `Unknown comparison "${kind}" in {{${inner}}}: use {{${filter.id}.previous: ${col}}} or {{${filter.id}.year_ago: ${col}}}`,
    )
  }
  return kind as ComparisonKind
}

function splitOptional(sql: string) {
  const segments: { text: string; optional: boolean }[] = []
  let rest = sql
  while (rest.length > 0) {
    const open = rest.indexOf('[[')
    const close = rest.indexOf(']]')
    if (close >= 0 && (open < 0 || close < open)) throw new Error('Found ]] without a matching [[')
    if (open < 0) {
      segments.push({ text: rest, optional: false })
      break
    }
    segments.push({ text: rest.slice(0, open), optional: false })
    const end = rest.indexOf(']]', open + 2)
    if (end < 0) throw new Error('Optional block [[ is never closed with ]]')
    const body = rest.slice(open + 2, end)
    if (body.includes('[[')) throw new Error('Optional blocks [[ ]] cannot be nested')
    segments.push({ text: body, optional: true })
    rest = rest.slice(end + 2)
  }
  return segments
}

export function compileFilters(
  sql: string,
  filters: DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  options?: CompileOptions,
): CompiledQuery {
  if (!sql.includes('{{') && !sql.includes('[[') && !sql.includes(']]')) return emptyQuery(sql)

  const byId = new Map((filters ?? []).map((filter) => [filter.id, filter]))
  const params: QueryParams = {}
  const referenced = new Set<string>()
  let grain: Grain | null = null
  let grainFilter: string | null = null
  let grainColumn: string | null = null
  let comparison: Comparison | null = null
  let breakdown: string | null = null
  const boundsByPlaceholder = new Map<string, DayRange | Grain>()
  let count = options?.paramStart ?? 0
  const bind = (value: QueryParam) => {
    const name = `p${++count}`
    params[name] = value
    return `$${name}`
  }
  const dayStart = (column: string, day: Day) => `${LOCAL_DAY_START}(${column}, ${bind(day)})`
  const defaultOf = (filter: DashboardFilter) => normalizeFilterValue(filter, filter.default)
  const valueOf = (filter: DashboardFilter) =>
    normalizeFilterValue(filter, Object.hasOwn(values, filter.id) ? values[filter.id] : filter.default)
  const knownEmpty = (filter: DashboardFilter) => {
    try {
      return isEmptyFilterValue(filter, valueOf(filter))
    } catch {
      return false
    }
  }

  const resolveGrain = (filter: DashboardFilter, value: FilterValue): Grain => {
    const choice = grainChoice(filter, filters ?? [], value)
    if (choice.kind === 'fixed') return choice.grain
    const followed = choice.follows
    if (followed === null) return 'year'
    referenced.add(followed.id)
    const period = valueOf(followed)
    const followedValue = period === null || period === undefined ? 'all_time' : String(period)
    const weekStart = options?.weekStart ?? MONDAY
    return autoGrain(periodValue(followedValue), today, weekStart)
  }

  const targetsPeriod = (filter: DashboardFilter) =>
    options?.periodFilterId === undefined || options.periodFilterId === filter.id

  const periodOptionsFor = (placeholder: FilterPlaceholder) => {
    const apply = placeholder.comparison === null && targetsPeriod(placeholder.filter)
    return {
      kind: placeholder.comparison ?? (apply ? (options?.periodAs ?? null) : null),
      lookback: apply ? options?.periodLookback : undefined,
      unclipped: apply && options?.unclippedComparison === true,
    }
  }

  const rangeSql = (column: string, range: DayRange, isComparison: boolean) => {
    if (isComparison) {
      if (range.from === null || range.to === null) return 'FALSE'
      return `(${column} >= ${dayStart(column, range.from)} AND ${column} < ${dayStart(column, range.to)})`
    }
    const conditions = [
      range.from && `${column} >= ${dayStart(column, range.from)}`,
      range.to && `${column} < ${dayStart(column, range.to)}`,
    ].filter(Boolean)
    return conditions.length === 0 ? 'TRUE' : `(${conditions.join(' AND ')})`
  }

  const expandDateRange = (placeholder: FilterPlaceholder, value: FilterValue) => {
    const { filter, column } = placeholder
    if (column === null) {
      throw new Error(`Date range filter "${filter.id}" needs a column: {{${filter.id}: created_at}}`)
    }
    const period = value === null ? 'all_time' : String(value)
    const { kind, lookback, unclipped } = periodOptionsFor(placeholder)
    const range = resolvePeriodRange(period, today, kind, lookback, unclipped, options?.weekStart ?? MONDAY)
    if (kind !== null) {
      boundsByPlaceholder.set(`${filter.id}.${kind}`, range)
      comparison ??= { kind, ...range }
      return rangeSql(column, range, true)
    }
    boundsByPlaceholder.set(filter.id, range)
    return rangeSql(column, range, false)
  }

  const expandGrain = (placeholder: FilterPlaceholder, value: FilterValue) => {
    const { filter, column } = placeholder
    grain = resolveGrain(filter, value)
    grainFilter = filter.id
    boundsByPlaceholder.set(filter.id, grain)
    grainColumn = column
    if (column !== null && options?.grainSql !== undefined) return options.grainSql
    if (column !== null && grain === 'week') return `${LOCAL_WEEK_START}(${LOCAL_TIME}(${column}))`
    const param = bind(grain)
    return column === null ? param : `date_trunc(${param}, ${LOCAL_TIME}(${column}))`
  }

  const expandScalarOrList = (placeholder: FilterPlaceholder, value: FilterValue, afterIn: boolean) => {
    const { filter, column } = placeholder
    const predicate = predicateFromFilterValue(filter, value)
    if (column !== null) return compileFilterPredicate(column, predicate, bind)
    const ref = `{{${filter.id}}}`
    if (isFilterCondition(value)) {
      throw new Error(
        `Filter "${filter.id}" cannot use operator "${value.op}" with bare ${ref}; use column-bound {{${filter.id}: col}} instead`,
      )
    }
    if (predicate.kind !== 'in') {
      throw new Error(
        `Filter "${filter.id}" cannot exclude values with bare ${ref}; use column-bound {{${filter.id}: col}} instead`,
      )
    }
    if (predicate.values.some((item) => item === null)) {
      throw new Error(
        `Filter "${filter.id}" cannot match blank (none) values with bare ${ref}; use column-bound {{${filter.id}: col}} instead`,
      )
    }
    const list = predicate.values.filter((item): item is string | number | boolean => item !== null)
    const [first] = list
    if (afterIn) return `(${list.map(bind).join(', ')})`
    if (filter.multiple) {
      throw new Error(
        `Filter "${filter.id}" allows several values; write IN ${ref} instead of comparing with =`,
      )
    }
    if (first === undefined) throw new Error(`Filter "${filter.id}" has no value`)
    return bind(first)
  }

  const expand = (placeholder: FilterPlaceholder, value: FilterValue, afterIn: boolean) => {
    if (placeholder.filter.type === 'date_range') return expandDateRange(placeholder, value)
    if (placeholder.filter.type === 'grain') return expandGrain(placeholder, value)
    return expandScalarOrList(placeholder, value, afterIn)
  }

  const resolveRequiredValue = (placeholder: FilterPlaceholder, optional: boolean) => {
    let value = valueOf(placeholder.filter) ?? null
    if (!optional && value === null) {
      value = defaultOf(placeholder.filter)
      if (value === null && placeholder.filter.type !== 'date_range') {
        throw new Error(
          `Filter "${placeholder.filter.id}" has no value and no default. Give it a default, or wrap the condition in an optional block: [[AND … {{${placeholder.filter.id}}}]]`,
        )
      }
    }
    return value
  }

  const readAsComparison = (placeholder: FilterPlaceholder) =>
    options?.periodAs !== undefined &&
    placeholder.filter.type === 'date_range' &&
    placeholder.comparison === null &&
    targetsPeriod(placeholder.filter)

  const expandPlaceholder = (placeholder: Placeholder, text: string, optional: boolean) => {
    if (placeholder.kind === 'breakdown') {
      const bound = options?.breakdown
      if (!bound) throw new Error('{{breakdown}} needs a breakdowns list on the widget')
      breakdown = bound.column
      return bound.sql
    }
    const value = resolveRequiredValue(placeholder, optional)
    return expand(placeholder, value, /\bin\s*$/i.test(text.slice(0, placeholder.start)))
  }

  const compileSegment = (text: string, optional: boolean) => {
    const placeholders = parsePlaceholders(text, byId, options?.breakdown)
    const filterPlaceholders = placeholders.filter((p): p is FilterPlaceholder => p.kind === 'filter')
    filterPlaceholders.forEach((p) => referenced.add(p.filter.id))
    if (optional) {
      if (filterPlaceholders.length === 0) {
        throw new Error(`Optional block [[${text}]] must contain a {{filter}}`)
      }
      if (filterPlaceholders.some((p) => knownEmpty(p.filter) && !readAsComparison(p))) return ''
    }
    let out = ''
    let last = 0
    for (const placeholder of placeholders) {
      out += text.slice(last, placeholder.start) + expandPlaceholder(placeholder, text, optional)
      last = placeholder.end
    }
    out += text.slice(last)
    if (out.includes('{{') || out.includes('}}')) throw new Error('Unbalanced {{ }} in widget SQL')
    return out
  }

  const compiled = splitOptional(sql)
    .map((segment) => compileSegment(segment.text, segment.optional))
    .join('')
  return {
    sql: compiled,
    params,
    filters: [...referenced].sort(),
    grain,
    grainFilter,
    grainColumn,
    comparison,
    breakdown,
    boundsByPlaceholder,
  }
}

export function compileSqlForAnalysis(sql: string, filters: DashboardFilter[] | undefined): string {
  if (!sql.includes('{{') && !sql.includes('[[') && !sql.includes(']]')) return sql
  try {
    return compileFilters(sql, filters, dummyFilterValues(filters), ANALYSIS_DAY).sql
  } catch {
    return sql
  }
}
