import { MONDAY, parsePeriod, periodDays, type Day, type Period, type Weekday } from '@etlo/calendar'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { grainChipLabel } from '~/features/dashboard/filters/grain'
import { formatCalendarDay } from '~/lib/format'
import type {
  DashboardData,
  DashboardFilter,
  DatePreset,
  FilterCapabilities,
  FilterOptions,
  FilterValue,
  Grain,
  NumberFilterValue,
  SelectExcludeValue,
  SelectItemValue,
  TextFilterValue,
} from '~/lib/engine'
import { formatExactNumber } from '~/lib/format'

export type SelectFilterMode = 'include' | 'exclude'

export interface SelectValueParts {
  mode: SelectFilterMode
  values: SelectItemValue[]
}

export function isSelectExclude(value: unknown): value is SelectExcludeValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { exclude?: unknown }).exclude)
  )
}

export function selectValueParts(value: FilterValue): SelectValueParts {
  if (value === null) return { mode: 'include', values: [] }
  if (isSelectExclude(value)) return { mode: 'exclude', values: value.exclude }
  if (Array.isArray(value)) return { mode: 'include', values: value }
  return { mode: 'include', values: [String(value)] }
}

export function encodeSelectValue(
  mode: SelectFilterMode,
  values: readonly SelectItemValue[],
  multiple: boolean,
): FilterValue {
  if (values.length === 0) return null
  if (mode === 'exclude') return { exclude: [...values] }
  if (multiple) return [...values]
  const [only] = values
  if (only === undefined) return null
  return only === null ? [null] : only
}

export function filterSupportsConditions(
  capabilities: FilterCapabilities | undefined,
  filterId: string,
): boolean {
  return capabilities?.[filterId]?.supportsConditions === true
}

export interface ShownFilter {
  filter: DashboardFilter
  value: FilterValue
  labels: FilterOptions[string] | undefined
  resolvedGrain: Grain | null
  problem: string | null
}

export type FilterProblems = DashboardData['filterProblems']

export interface FilterReading {
  text: string
  active: boolean
}

export const DATE_PRESET_LABELS: Record<DatePreset, string> = {
  last_7_days: 'Last 7 days',
  last_30_days: 'Last 30 days',
  last_90_days: 'Last 90 days',
  this_week: 'This week',
  last_week: 'Last week',
  this_month: 'This month',
  last_month: 'Last month',
  this_quarter: 'This quarter',
  last_quarter: 'Last quarter',
  year_to_date: 'Year to date',
  last_12_months: 'Last 12 months',
  last_year: 'Last year',
  all_time: 'All time',
}

function effectiveValue(filter: DashboardFilter, state: FilterState): FilterValue {
  const explicit = state[filter.id]
  return explicit !== undefined ? explicit : (filter.default ?? null)
}

const MAX_NAMED_SELECT_VALUES = 2

export function staticFilterOptions(filter: DashboardFilter): FilterOptions[string] | undefined {
  if (filter.type !== 'select' || !Array.isArray(filter.options)) return undefined
  return {
    options: filter.options.map((option) =>
      typeof option === 'string'
        ? { value: option, label: option }
        : { value: option.value, label: option.label ?? option.value },
    ),
    error: null,
  }
}

export function resolveFilterOptions(
  filter: DashboardFilter,
  options: FilterOptions | undefined,
): FilterOptions[string] | undefined {
  return staticFilterOptions(filter) ?? options?.[filter.id]
}

const isSqlSelectFilter = (filter: DashboardFilter) =>
  filter.type === 'select' && typeof filter.options === 'string'

export function hasSqlSelectFilter(filters: readonly DashboardFilter[]) {
  return filters.some(isSqlSelectFilter)
}

export function needsFilterOptionLabels(filters: readonly DashboardFilter[], state: FilterState) {
  return filters.some((filter) => {
    if (!isSqlSelectFilter(filter)) return false
    const { mode, values } = selectValueParts(effectiveValue(filter, state))
    if (values.length === 0 || !values.some((item) => item !== null)) return false
    return mode === 'exclude' ? values.length === 1 : values.length <= MAX_NAMED_SELECT_VALUES
  })
}

export function shownFilters(
  filters: readonly DashboardFilter[],
  state: FilterState,
  options: FilterOptions | undefined,
  resolvedGrain: Grain | null,
  problems: FilterProblems,
): ShownFilter[] {
  return filters.map((filter) => ({
    filter,
    value: effectiveValue(filter, state),
    labels: resolveFilterOptions(filter, options),
    resolvedGrain,
    problem: problems[filter.id] ?? null,
  }))
}

const formatDay = (d: string, withYear: boolean) =>
  formatCalendarDay(new Date(`${d}T00:00:00Z`), { withYear, utc: true })

function fixedDatesLabel(days: Period) {
  switch (days.kind) {
    case 'span':
      if (days.first === days.last) return formatDay(days.first, true)
      return `${formatDay(days.first, days.first.slice(0, 4) !== days.last.slice(0, 4))} – ${formatDay(days.last, true)}`
    case 'since':
      return `Since ${formatDay(days.first, true)}`
    case 'until':
      return `Until ${formatDay(days.last, true)}`
    case 'all-time':
      return 'All time'
  }
}

export function resolvedPresetSpan(
  value: FilterValue,
  today: Day,
  weekStart: Weekday = MONDAY,
): string | null {
  if (typeof value !== 'string' || value === '') return null
  const parsed = parsePeriod(value)
  if (parsed.kind !== 'preset' || parsed.preset === 'all_time') return null
  return fixedDatesLabel(periodDays(parsed, today, weekStart))
}

export function dateLabel(value: FilterValue) {
  if (typeof value !== 'string' || value === '') return 'All time'
  const parsed = parsePeriod(value)
  if (parsed.kind === 'problem') return value
  if (parsed.kind === 'preset') return DATE_PRESET_LABELS[parsed.preset]
  return fixedDatesLabel(parsed.days)
}

const selectedValues = (value: FilterValue): SelectItemValue[] => selectValueParts(value).values

function selectItemLabel(item: SelectItemValue, labels: ReadonlyMap<SelectItemValue, string>): string {
  if (item === null) return '(none)'
  return labels.get(item) ?? item
}

export function selectSummary(value: FilterValue, options: FilterOptions[string] | undefined) {
  const { mode, values } = selectValueParts(value)
  if (values.length === 0) return 'All'
  const labels = new Map<SelectItemValue, string>(options?.options.map((o) => [o.value, o.label]))
  if (mode === 'exclude') {
    const [only] = values
    if (values.length === 1 && only !== undefined) return `not ${selectItemLabel(only, labels)}`
    return `not ${values.length} selected`
  }
  if (values.length > MAX_NAMED_SELECT_VALUES) return `${values.length} selected`
  return values.map((v) => selectItemLabel(v, labels)).join(', ')
}

const TEXT_VALUE_OP_SET = new Set(['is', 'is_not', 'contains', 'does_not_contain', 'starts_with'])
const NUMBER_VALUE_OP_SET = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'])
const UNARY_OP_SET = new Set(['is_empty', 'is_not_empty'])

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isFiniteOrNull = (value: unknown): value is number | null => value === null || isFiniteNumber(value)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isFilterConditionValue(value: unknown): value is TextFilterValue | NumberFilterValue {
  if (!isPlainRecord(value)) return false
  const op = value.op
  if (typeof op !== 'string') return false
  if (UNARY_OP_SET.has(op)) return true
  if (op === 'between') return isFiniteOrNull(value.min) && isFiniteOrNull(value.max)
  if (TEXT_VALUE_OP_SET.has(op)) return typeof value.value === 'string'
  if (NUMBER_VALUE_OP_SET.has(op)) return isFiniteNumber(value.value)
  return false
}

const TEXT_OP_PREFIX: Record<'is' | 'is_not' | 'contains' | 'does_not_contain' | 'starts_with', string> = {
  is: '',
  is_not: 'not ',
  contains: 'contains ',
  does_not_contain: 'does not contain ',
  starts_with: 'starts with ',
}

function textConditionReading(value: TextFilterValue | NumberFilterValue): FilterReading {
  switch (value.op) {
    case 'is_empty':
      return { text: 'is empty', active: true }
    case 'is_not_empty':
      return { text: 'is not empty', active: true }
    case 'is':
    case 'is_not':
    case 'contains':
    case 'does_not_contain':
    case 'starts_with':
      return value.value === ''
        ? { text: 'Any', active: false }
        : { text: `${TEXT_OP_PREFIX[value.op]}${value.value}`, active: true }
    case 'eq':
    case 'neq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
    case 'between':
    default:
      return { text: 'Any', active: false }
  }
}

function textReading(value: FilterValue): FilterReading {
  if (value === null) return { text: 'Any', active: false }
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value)
    return text === '' ? { text: 'Any', active: false } : { text, active: true }
  }
  return isFilterConditionValue(value) ? textConditionReading(value) : { text: 'Any', active: false }
}

function formatBetweenReading(min: number | null, max: number | null): FilterReading {
  if (min !== null && max !== null) {
    return { text: `${formatExactNumber(min)} – ${formatExactNumber(max)}`, active: true }
  }
  if (min !== null) return { text: `≥ ${formatExactNumber(min)}`, active: true }
  if (max !== null) return { text: `≤ ${formatExactNumber(max)}`, active: true }
  return { text: 'Any', active: false }
}

const NUMBER_OP_PREFIX: Record<'neq' | 'gt' | 'gte' | 'lt' | 'lte', string> = {
  neq: '≠',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
}

function numberConditionReading(value: TextFilterValue | NumberFilterValue): FilterReading {
  switch (value.op) {
    case 'is_empty':
      return { text: 'is empty', active: true }
    case 'is_not_empty':
      return { text: 'is not empty', active: true }
    case 'between':
      return formatBetweenReading(value.min, value.max)
    case 'eq':
      return { text: formatExactNumber(value.value), active: true }
    case 'neq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return { text: `${NUMBER_OP_PREFIX[value.op]} ${formatExactNumber(value.value)}`, active: true }
    case 'is':
    case 'is_not':
    case 'contains':
    case 'does_not_contain':
    case 'starts_with':
    default:
      return { text: 'Any', active: false }
  }
}

function numberReading(value: FilterValue): FilterReading {
  if (value === null) return { text: 'Any', active: false }
  if (typeof value === 'number') return { text: formatExactNumber(value), active: true }
  if (typeof value === 'string') {
    const parsed = value.trim() === '' ? NaN : Number(value)
    return Number.isFinite(parsed)
      ? { text: formatExactNumber(parsed), active: true }
      : { text: value, active: true }
  }
  return isFilterConditionValue(value) ? numberConditionReading(value) : { text: 'Any', active: false }
}

export function filterReading({ filter, value, labels, resolvedGrain }: ShownFilter): FilterReading {
  switch (filter.type) {
    case 'date_range':
      return { text: dateLabel(value), active: typeof value === 'string' && value !== 'all_time' }
    case 'grain':
      return { text: grainChipLabel(value, resolvedGrain), active: value !== (filter.default ?? null) }
    case 'select': {
      const selected = selectedValues(value)
      return { text: selectSummary(value, labels), active: selected.length > 0 }
    }
    case 'number':
      return numberReading(value)
    case 'text':
      return textReading(value)
  }
}
