import {
  autoGrain,
  GRAIN_UNIT,
  MONDAY,
  parsePeriod,
  periodDays,
  ROLLING_WINDOWS,
  type Day,
} from '@etlo/calendar'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { GRAIN_CHOICES } from '~/features/dashboard/filters/grain'
import type {
  DashboardFilter,
  ExploreCalculation,
  ExploreCalculationAvailability,
  ExploreComparison,
  ExploreComparisonAvailability,
  ExploreNarrowing,
  ExplorePoint,
  FilterValue,
  Grain,
  MetricExploreInput,
  WidgetDef,
  WidgetType,
} from '~/lib/engine'

export { ROLLING_WINDOWS }

export function rollingWindowLabel(window: number, grain: Grain): string {
  return `${window}${GRAIN_UNIT[grain]} rolling`
}

const KNOWN_ROLLING_WINDOWS = new Set<number>(Object.values(ROLLING_WINDOWS).flat())
const CONCRETE_GRAINS: ReadonlySet<string> = new Set<Grain>(['day', 'week', 'month', 'quarter', 'year'])

export interface ExploreState {
  filters: FilterState
  breakdown: string | null
  narrowings: ExploreNarrowing[]
  type: WidgetType | undefined
  point: ExplorePoint | undefined
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
}

export interface ExploreRead {
  widgetId: string | null
  state: ExploreState
  dropped: string[]
}

export interface ExploreOffer {
  filters: readonly DashboardFilter[]
  breakdowns: readonly string[] | undefined
  ownBreakdown: string | null
  rowsColumns: readonly string[] | undefined
  types: readonly WidgetType[] | undefined
  comparisonAvailability?: ExploreComparisonAvailability | undefined
  calculationAvailability?: ExploreCalculationAvailability | undefined
}

export function adaptCalculationForGrain(
  calculation: ExploreCalculation | null,
  nextGrain: Grain | null,
): ExploreCalculation | null {
  if (calculation === null || calculation.kind !== 'rolling' || nextGrain === null) return calculation
  const windows = ROLLING_WINDOWS[nextGrain]
  if (windows.includes(calculation.window)) return calculation
  const first = windows[0]
  return first === undefined ? null : { kind: 'rolling', window: first }
}

export interface FilterContext {
  grain: Grain | null
  periodBounded: boolean | null
}

function rawFilterText(filter: DashboardFilter, state: FilterState): string | null {
  const value = Object.hasOwn(state, filter.id) ? state[filter.id] : filter.default
  if (value === undefined || value === null || value === '') return null
  return String(value)
}

function findDateFilterForGrain(
  filters: readonly DashboardFilter[],
  grainFilter: DashboardFilter | undefined,
): DashboardFilter | undefined {
  const dateFilters = filters.filter((filter) => filter.type === 'date_range')
  if (grainFilter?.follows) {
    const followed = dateFilters.find((filter) => filter.id === grainFilter.follows)
    if (followed) return followed
  }
  return dateFilters[0]
}

function resolvedGrainValue(
  grainFilter: DashboardFilter | undefined,
  dateFilter: DashboardFilter | undefined,
  state: FilterState,
  dateState: FilterState,
  today: Day,
): Grain | null {
  if (!grainFilter) return null
  const raw = rawFilterText(grainFilter, state) ?? 'auto'
  if (CONCRETE_GRAINS.has(raw)) return raw as Grain
  if (!dateFilter) return 'year'
  const periodText = rawFilterText(dateFilter, dateState) ?? 'all_time'
  const parsed = parsePeriod(periodText)
  if (parsed.kind === 'problem') return null
  return autoGrain(parsed, today, MONDAY)
}

function isDateFilterBounded(
  dateFilter: DashboardFilter | undefined,
  state: FilterState,
  today: Day,
): boolean | null {
  if (!dateFilter) return null
  const periodText = rawFilterText(dateFilter, state) ?? 'all_time'
  const parsed = parsePeriod(periodText)
  if (parsed.kind === 'problem') return false
  return periodDays(parsed, today, MONDAY).kind === 'span'
}

export interface FilterRefs {
  grainFilterId: string | null
  periodFilterId: string | null
  ignoresFilters?: WidgetDef['ignoresFilters']
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

function declaredFilterIds(widget: WidgetDef): Set<string> {
  const text = `${widget.rows ?? ''}\n${widget.sql ?? ''}`
  const ids = new Set<string>()
  for (const match of text.matchAll(PLACEHOLDER)) {
    const inner = match[1] ?? ''
    const colon = inner.indexOf(':')
    const name = (colon < 0 ? inner : inner.slice(0, colon)).trim()
    const dot = name.indexOf('.')
    ids.add(dot < 0 ? name : name.slice(0, dot))
  }
  return ids
}

function pickDateAndGrainFilters(
  grainFilter: DashboardFilter | undefined,
  dateFilters: readonly DashboardFilter[],
): FilterRefs {
  const followed = grainFilter?.follows
    ? dateFilters.find((filter) => filter.id === grainFilter.follows)
    : undefined
  const periodFilter = followed ?? dateFilters[0]
  return {
    grainFilterId: grainFilter?.id ?? null,
    periodFilterId: periodFilter?.id ?? null,
  }
}

export function widgetFilterRefs(widget: WidgetDef, filters: readonly DashboardFilter[]): FilterRefs {
  if (widget.ignoresFilters === true) {
    return { grainFilterId: null, periodFilterId: null, ignoresFilters: true }
  }
  const ignored = Array.isArray(widget.ignoresFilters) ? new Set(widget.ignoresFilters) : null
  const active = ignored ? filters.filter((filter) => !ignored.has(filter.id)) : filters
  const isMetric = widget.metric !== undefined || (widget.metrics !== undefined && widget.metrics.length > 0)
  const names = isMetric ? null : declaredFilterIds(widget)
  const reads = (filter: DashboardFilter) => names === null || names.has(filter.id)
  return {
    ...pickDateAndGrainFilters(
      active.find((filter) => filter.type === 'grain' && reads(filter)),
      active.filter((filter) => filter.type === 'date_range' && reads(filter)),
    ),
    ignoresFilters: widget.ignoresFilters,
  }
}

const isFilterIdIgnored = (ignores: WidgetDef['ignoresFilters'], id: string) =>
  ignores === true || (Array.isArray(ignores) && ignores.includes(id))

export function resolveFilterContext(
  filters: readonly DashboardFilter[],
  state: FilterState,
  today: Day,
  refs?: FilterRefs,
): FilterContext {
  const grainFilter =
    refs !== undefined
      ? filters.find((filter) => filter.id === refs.grainFilterId)
      : filters.find((filter) => filter.type === 'grain')
  const grainDateFilter = findDateFilterForGrain(filters, grainFilter)
  const dateFilter =
    refs !== undefined ? filters.find((filter) => filter.id === refs.periodFilterId) : grainDateFilter
  const grainDateIgnored =
    grainDateFilter !== undefined && isFilterIdIgnored(refs?.ignoresFilters, grainDateFilter.id)
  const grainDateState = grainDateIgnored ? {} : state
  return {
    grain: resolvedGrainValue(grainFilter, grainDateFilter, state, grainDateState, today),
    periodBounded: isDateFilterBounded(dateFilter, state, today),
  }
}

export function ownBreakdown(widget: WidgetDef): string | null {
  return widget.breakdowns === undefined ? null : (widget.breakdown ?? null)
}

const DASHBOARD = 'dashboard'
const WIDGET = 'widget'
const METRIC = 'metric'
const FILTERS = 'explore.filters'
const BREAKDOWN = 'explore.breakdown'
const NARROWINGS = 'explore.narrowings'
const TYPE = 'explore.type'
const POINT = 'explore.point'
const COMPARE = 'explore.compare'
const CALC = 'explore.calc'

const KNOWN_TYPES: Record<WidgetType, true> = {
  kpi: true,
  bar: true,
  line: true,
  area: true,
  pie: true,
  table: true,
  pivot: true,
  cohort: true,
  funnel: true,
  waterfall: true,
  scatter: true,
}

export const widgetInUrl = () => new URLSearchParams(window.location.search).get(WIDGET)
export const metricInUrl = () => new URLSearchParams(window.location.search).get(METRIC)

export function urlWithoutExplore(href: string) {
  const url = new URL(href)
  for (const name of [
    DASHBOARD,
    WIDGET,
    METRIC,
    FILTERS,
    BREAKDOWN,
    NARROWINGS,
    TYPE,
    POINT,
    COMPARE,
    CALC,
  ]) {
    url.searchParams.delete(name)
  }
  return url
}

function encodeCalculation(calculation: ExploreCalculation): string {
  return calculation.kind === 'cumulative' ? 'cum' : `roll:${calculation.window}`
}

function writeExploreParams(searchParams: URLSearchParams, state: ExploreState) {
  searchParams.set(FILTERS, JSON.stringify(state.filters))
  searchParams.set(BREAKDOWN, JSON.stringify(state.breakdown))
  if (state.narrowings.length > 0) {
    const pairs = state.narrowings.map((narrowing) => [narrowing.column, narrowing.value])
    searchParams.set(NARROWINGS, JSON.stringify(pairs))
  }
  if (state.type !== undefined) searchParams.set(TYPE, state.type)
  if (state.point !== undefined) searchParams.set(POINT, JSON.stringify(state.point))
  if (state.comparison !== null) searchParams.set(COMPARE, state.comparison)
  if (state.calculation !== null) searchParams.set(CALC, encodeCalculation(state.calculation))
}

export function urlWithExplore(href: string, dashboardId: string, widgetId: string, state: ExploreState) {
  const url = urlWithoutExplore(href)
  url.searchParams.set(DASHBOARD, dashboardId)
  url.searchParams.set(WIDGET, widgetId)
  writeExploreParams(url.searchParams, state)
  return url
}

export function urlWithMetricExplore(href: string, metricId: string, state: ExploreState) {
  const url = urlWithoutExplore(href)
  url.searchParams.set(METRIC, metricId)
  writeExploreParams(url.searchParams, state)
  return url
}

const UNREADABLE = Symbol('unreadable')

function parsed(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return UNREADABLE
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type PointValue = ExploreNarrowing['value']

const isPointValue = (value: unknown): value is PointValue =>
  value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)

function readFilters(value: unknown): FilterState | undefined {
  return isRecord(value) ? (value as FilterState) : undefined
}

function readBreakdown(value: unknown): string | null | undefined {
  return value === null || typeof value === 'string' ? value : undefined
}

function readNarrowings(value: unknown, dropped: string[]): ExploreNarrowing[] | undefined {
  if (!Array.isArray(value)) return undefined
  const narrowings: ExploreNarrowing[] = []
  for (const pair of value as unknown[]) {
    const [column, kept] = Array.isArray(pair) ? (pair as unknown[]) : []
    if (typeof column === 'string' && isPointValue(kept)) narrowings.push({ column, value: kept })
    else dropped.push(typeof column === 'string' ? `the narrowing on "${column}"` : 'a narrowing')
  }
  return narrowings
}

function readPoint(value: unknown): ExplorePoint | undefined {
  if (!isRecord(value)) return undefined
  const point: ExplorePoint = {}
  if ('x' in value && isPointValue(value.x)) point.x = value.x
  if ('series' in value && isPointValue(value.series)) point.series = value.series
  if (value.comparison === true) point.comparison = true
  const read = Object.keys(point).length
  return read === Object.keys(value).length ? point : undefined
}

function readComparisonParam(raw: string | null, dropped: string[]): ExploreComparison | null {
  if (raw === null) return null
  if (raw === 'previous' || raw === 'year_ago') return raw
  dropped.push(`the comparison "${raw}"`)
  return null
}

function readCalculationParam(raw: string | null, dropped: string[]): ExploreCalculation | null {
  if (raw === null) return null
  if (raw === 'cum') return { kind: 'cumulative' }
  const rolling = /^roll:(\d+)$/.exec(raw)
  if (rolling) {
    const window = Number(rolling[1])
    if (KNOWN_ROLLING_WINDOWS.has(window)) return { kind: 'rolling', window }
  }
  dropped.push(`the calculation "${raw}"`)
  return null
}

export function initialMetricExploreCut(metricId: string, search: string): MetricExploreInput {
  const params = new URLSearchParams(search)
  if (params.get(METRIC) !== metricId) return { filters: {}, narrowings: [] }
  const rawFilters = params.get(FILTERS)
  const filters = (rawFilters !== null ? readFilters(parsed(rawFilters)) : undefined) ?? {}
  const rawBreakdown = params.get(BREAKDOWN)
  const breakdown = rawBreakdown !== null ? readBreakdown(parsed(rawBreakdown)) : undefined
  return {
    filters,
    ...(breakdown !== undefined && breakdown !== null ? { breakdown } : {}),
    narrowings: [],
  }
}

export function readExplore(
  search: string,
  dashboardFilters: FilterState,
  widgetBreakdown: string | null,
): ExploreRead {
  const params = new URLSearchParams(search)
  const dropped: string[] = []
  function read<T>(name: string, what: string, from: (value: unknown) => T | undefined): T | undefined {
    const raw = params.get(name)
    if (raw === null) return undefined
    const value = from(parsed(raw))
    if (value === undefined) dropped.push(what)
    return value
  }
  const filters = read(FILTERS, 'the filter values', readFilters)
  const breakdown = read(BREAKDOWN, 'the breakdown', readBreakdown)
  const narrowings = read(NARROWINGS, 'the narrowings', (value) => readNarrowings(value, dropped))
  const type = params.get(TYPE)
  const knownType = type !== null && type in KNOWN_TYPES
  if (type !== null && !knownType) dropped.push(`the chart type "${type}"`)
  const point = read(POINT, 'the point', readPoint)
  const comparison = readComparisonParam(params.get(COMPARE), dropped)
  const calculation = readCalculationParam(params.get(CALC), dropped)
  return {
    widgetId: params.get(WIDGET),
    state: {
      filters: filters ?? dashboardFilters,
      breakdown: breakdown === undefined ? widgetBreakdown : breakdown,
      narrowings: narrowings ?? [],
      type: knownType ? (type as WidgetType) : undefined,
      point,
      comparison,
      calculation,
    },
    dropped,
  }
}

const isText = (value: unknown) => typeof value === 'string' || typeof value === 'number'
const isSelectItem = (value: unknown) => value === null || isText(value)
const TEXT_VALUE_OPS = new Set(['is', 'is_not', 'contains', 'does_not_contain', 'starts_with'])
const NUMBER_VALUE_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'])
const UNARY_OPS = new Set(['is_empty', 'is_not_empty'])

function isSelectItemList(items: unknown, multiple: boolean): boolean {
  return Array.isArray(items) && items.every(isSelectItem) && (multiple || items.length <= 1)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function takesSelectValue(filter: DashboardFilter, value: unknown): boolean {
  const multiple = Boolean(filter.multiple)
  if (isText(value)) return true
  if (Array.isArray(value)) return isSelectItemList(value, multiple)
  if (!isPlainRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length === 1 && isSelectItemList(value.exclude, multiple)
}

function takesTextValue(value: unknown): boolean {
  if (isText(value)) return true
  if (!isPlainRecord(value) || typeof value.op !== 'string') return false
  const keys = Object.keys(value)
  if (UNARY_OPS.has(value.op)) return keys.length === 1
  return TEXT_VALUE_OPS.has(value.op) && keys.length === 2 && typeof value.value === 'string'
}

function takesBetweenValue(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (keys.length !== 3 || !Object.hasOwn(value, 'min') || !Object.hasOwn(value, 'max')) return false
  const minOk = value.min === null || isFiniteNumber(value.min)
  const maxOk = value.max === null || isFiniteNumber(value.max)
  if (!minOk || !maxOk) return false
  return !(isFiniteNumber(value.min) && isFiniteNumber(value.max) && value.min > value.max)
}

function takesNumberValue(value: unknown): boolean {
  if (isText(value)) return String(value).trim() !== '' && Number.isFinite(Number(value))
  if (!isPlainRecord(value) || typeof value.op !== 'string') return false
  const keys = Object.keys(value)
  if (UNARY_OPS.has(value.op)) return keys.length === 1
  if (value.op === 'between') return takesBetweenValue(value)
  return NUMBER_VALUE_OPS.has(value.op) && keys.length === 2 && isFiniteNumber(value.value)
}

function takes(filter: DashboardFilter, value: FilterValue): boolean {
  if (value === null) return true
  switch (filter.type) {
    case 'grain':
      return GRAIN_CHOICES.some((choice) => choice === value)
    case 'date_range':
      return typeof value === 'string' && parsePeriod(value).kind !== 'problem'
    case 'number':
      return takesNumberValue(value)
    case 'select':
      return takesSelectValue(filter, value)
    case 'text':
      return takesTextValue(value)
  }
}

function settledFilters(state: FilterState, filters: readonly DashboardFilter[], dropped: string[]) {
  const kept: FilterState = {}
  for (const [id, value] of Object.entries(state)) {
    const filter = filters.find((candidate) => candidate.id === id)
    if (!filter) dropped.push(`the filter "${id}"`)
    else if (!takes(filter, value)) dropped.push(`the value of ${filter.label}`)
    else kept[id] = value
  }
  return kept
}

function settledNarrowings(
  narrowings: ExploreNarrowing[],
  rowsColumns: readonly string[] | undefined,
  dropped: string[],
) {
  if (rowsColumns === undefined) return narrowings
  const known = new Set(rowsColumns.map((column) => column.toLowerCase()))
  return narrowings.filter((narrowing) => {
    const kept = known.has(narrowing.column.toLowerCase())
    if (!kept) dropped.push(`the narrowing on "${narrowing.column}"`)
    return kept
  })
}

function settledComparison(
  comparison: ExploreComparison | null,
  availability: ExploreComparisonAvailability | undefined,
  dropped: string[],
): ExploreComparison | null {
  if (comparison === null || availability === undefined || availability.status === 'available') {
    return comparison
  }
  dropped.push('the comparison')
  return null
}

function settledCalculation(
  calculation: ExploreCalculation | null,
  availability: ExploreCalculationAvailability | undefined,
  dropped: string[],
): ExploreCalculation | null {
  if (calculation === null || availability === undefined) return calculation
  if (calculation.kind === 'cumulative') {
    if (availability.cumulative.status === 'available') return calculation
    dropped.push(
      availability.cumulative.status === 'ineligible' ? 'the calculation' : 'the cumulative calculation',
    )
    return null
  }
  if (
    availability.rolling.status === 'available' &&
    availability.rolling.windows.includes(calculation.window)
  ) {
    return calculation
  }
  dropped.push(availability.rolling.status === 'ineligible' ? 'the calculation' : 'the rolling average')
  return null
}

export function settleExplore(state: ExploreState, offer: ExploreOffer) {
  const dropped: string[] = []
  const filters = settledFilters(state.filters, offer.filters, dropped)
  let { breakdown, type } = state
  if (breakdown !== null && offer.breakdowns !== undefined && !offer.breakdowns.includes(breakdown)) {
    dropped.push(`the breakdown by "${breakdown}"`)
    breakdown = offer.ownBreakdown
  }
  const narrowings = settledNarrowings(state.narrowings, offer.rowsColumns, dropped)
  if (type !== undefined && offer.types !== undefined && !offer.types.includes(type)) {
    dropped.push(`the chart type "${type}"`)
    type = undefined
  }
  const comparison = settledComparison(state.comparison, offer.comparisonAvailability, dropped)
  const calculation = settledCalculation(state.calculation, offer.calculationAvailability, dropped)
  const unchanged = dropped.length === 0
  return {
    state: unchanged ? state : { ...state, filters, breakdown, narrowings, type, comparison, calculation },
    dropped,
  }
}
