import { autoGrain, MONDAY, parsePeriod, type Day, type Grain, type Weekday } from '@etlo/calendar'
import type { MetricFilterEntry, ResolvedLeafLeg } from '../../metrics/index.ts'
import { conditionToPredicate, type FilterPredicate } from '../../shared/filter-predicates.ts'
import { filterIgnoredIds, isFilterIgnored, stripIgnoredFilterValues } from '../../shared/ignores-filters.ts'
import type { MetricDef } from '../../shared/metrics.ts'
import { periodValue, resolvePeriodRange, type DayRange } from '../../shared/period-bounds.ts'
import type {
  BreakdownDef,
  DashboardFilter,
  FilterValue,
  IgnoresFilters,
  WidgetDef,
} from '../../shared/types.ts'
import { grainChoice, readFilterValues, type FilterValues, type GrainChoice } from '../filters.ts'

interface BoundDimensionFilter {
  filter: DashboardFilter
  dimKey: string
}

export interface BoundMetricFilters {
  dateFilter: DashboardFilter | null
  grainFilter: DashboardFilter | null
  dimensions: BoundDimensionFilter[]
}

export interface MetricFilterInputs {
  period: string | null
  grain: Grain | 'auto' | null
  dimFilters: MetricFilterEntry[]
  referenced: string[]
  grainFilterId: string | null
  boundsByPlaceholder: Map<string, DayRange | Grain>
}

export function dimensionLabelMap(leaves: readonly ResolvedLeafLeg[]): Map<string, string> {
  const labels = new Map<string, string>()
  for (const leaf of leaves) {
    if (leaf.modelFile.sidecar.kind !== 'valid') continue
    const dims = leaf.modelFile.sidecar.dimensions ?? {}
    for (const [key, entry] of Object.entries(dims)) {
      if (!labels.has(key) && entry.label) labels.set(key, entry.label)
    }
  }
  return labels
}

function unknownBreakdownError(
  column: string,
  allowedDimensions: readonly string[],
  isMultiLeg: boolean,
): string {
  const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
  if (isMultiLeg) {
    return `Breakdown "${column}" is not shared across every metric in this widget. Shared dimensions: ${hint}.`
  }
  return `Unknown breakdown "${column}" for this metric widget. Valid dimensions: ${hint}.`
}

function validateDeclaredBreakdowns(
  breakdowns: readonly BreakdownDef[],
  allowedSet: ReadonlySet<string>,
  allowedDimensions: readonly string[],
  isMultiLeg: boolean,
): string | null {
  if (breakdowns.length === 0) {
    return 'breakdowns is empty; list at least one column or leave breakdowns out'
  }
  if (breakdowns.length > 12) {
    return `breakdowns lists ${breakdowns.length} columns; keep it to 12 or fewer`
  }
  const seen = new Set<string>()
  for (const entry of breakdowns) {
    if (!allowedSet.has(entry.column)) {
      return unknownBreakdownError(entry.column, allowedDimensions, isMultiLeg)
    }
    const lower = entry.column.toLowerCase()
    if (seen.has(lower)) {
      return `breakdowns lists "${entry.column}" more than once; name each column once`
    }
    seen.add(lower)
  }
  return null
}

export function buildBreakdowns(
  widget: WidgetDef,
  allowedDimensions: readonly string[],
  labels: ReadonlyMap<string, string>,
  hasBreakdownFilter: boolean,
  isMultiLeg: boolean,
): { ok: true; breakdowns: BreakdownDef[] | undefined } | { ok: false; error: string } {
  if (widget.type === 'kpi' && widget.breakdown !== undefined) {
    return {
      ok: false,
      error:
        'KPI metric widgets cannot use breakdown; remove breakdown or use bar, line, area, pie, table, or pivot.',
    }
  }
  const allowedSet = new Set(allowedDimensions)
  if (widget.breakdown !== undefined && !allowedSet.has(widget.breakdown)) {
    return { ok: false, error: unknownBreakdownError(widget.breakdown, allowedDimensions, isMultiLeg) }
  }
  if (widget.type === 'kpi' || hasBreakdownFilter) return { ok: true, breakdowns: undefined }
  if (widget.breakdowns !== undefined) {
    const error = validateDeclaredBreakdowns(widget.breakdowns, allowedSet, allowedDimensions, isMultiLeg)
    if (error !== null) return { ok: false, error }
    return { ok: true, breakdowns: widget.breakdowns }
  }
  if (allowedDimensions.length === 0) return { ok: true, breakdowns: undefined }
  return {
    ok: true,
    breakdowns: allowedDimensions.slice(0, 12).map((column) => ({
      column,
      label: labels.get(column) ?? column,
    })),
  }
}

function missingDefaultBreakdownError(widget: WidgetDef): string | null {
  if (widget.type === 'pie' || widget.type === 'kpi') return null
  if (widget.breakdown === undefined || widget.breakdowns === undefined) return null
  if (widget.breakdowns.some((entry) => entry.column === widget.breakdown)) return null
  const allowed = widget.breakdowns.map((entry) => entry.column).join(', ')
  return `breakdown "${widget.breakdown}" is not in breakdowns (${allowed}); pick one from breakdowns or leave breakdown unset`
}

export function isBoundedPeriod(text: string): boolean {
  const parsed = parsePeriod(text)
  if (parsed.kind === 'problem') return false
  if (parsed.kind === 'preset') return parsed.preset !== 'all_time'
  return parsed.days.kind === 'span'
}

export function validateWidgetTimeOptions(widget: WidgetDef, hasTime: boolean): string | null {
  if (widget.period !== undefined) {
    const parsed = parsePeriod(widget.period)
    if (parsed.kind === 'problem') {
      return `Invalid period "${widget.period}": ${parsed.problem}. Use a preset like "last_30_days", "last_month", "year_to_date", "all_time", or a range like "2026-01-01..2026-03-31".`
    }
    if (widget.period !== 'all_time' && !hasTime) {
      return `Widget "${widget.id}" sets period "${widget.period}", but the metric has no timeColumn; remove period, set period: "all_time", or declare timeColumn on the model or metric.`
    }
  }
  if (widget.grain !== undefined && widget.grain !== null && !hasTime) {
    return `Widget "${widget.id}" sets grain "${widget.grain}", but the metric has no timeColumn; remove grain (or set grain: null with a breakdown), or declare timeColumn on the model or metric.`
  }
  return null
}

function breakdownFilterConflict(
  widget: WidgetDef,
  hasGrain: boolean,
  hasBreakdownFilter: boolean,
): string | null {
  if (!hasBreakdownFilter || !hasGrain) return null
  if (widget.breakdown === undefined && widget.breakdowns === undefined) return null
  return 'This dashboard has a filter with id "breakdown"; rename that filter before setting breakdown on a time-series metric widget, or set grain: null for a categorical breakdown.'
}

function typeAxisProblem(
  widget: WidgetDef,
  hasGrain: boolean,
  allowedDimensions: readonly string[],
): string | null {
  if (widget.type === 'pie' && hasGrain && widget.breakdown !== undefined) {
    return `Pie metric widgets cannot combine grain and breakdown; omit grain (or set grain: null) to slice by "${widget.breakdown}", or remove breakdown.`
  }
  if (widget.type === 'pivot' && (!hasGrain || allowedDimensions.length === 0)) {
    return 'Pivot metric widgets need both a time grain and a dimension to pivot by; set a time grain and ensure the metric has dimensions, or use type "bar" or "table".'
  }
  return null
}

function missingAxisProblem(
  widget: WidgetDef,
  hasGrain: boolean,
  allowedDimensions: readonly string[],
): string | null {
  if (widget.type === 'kpi' || widget.type === 'table' || hasGrain || widget.breakdown !== undefined) {
    return null
  }
  const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
  return `Widget "${widget.id}" (${widget.type}) has no time grain and no breakdown; set breakdown (available: ${hint}), add a grain, or use type "kpi".`
}

export function validateMetricAxes(
  widget: WidgetDef,
  hasGrain: boolean,
  allowedDimensions: readonly string[],
  hasBreakdownFilter = false,
): string | null {
  return (
    breakdownFilterConflict(widget, hasGrain, hasBreakdownFilter) ??
    typeAxisProblem(widget, hasGrain, allowedDimensions) ??
    missingAxisProblem(widget, hasGrain, allowedDimensions) ??
    (hasGrain ? missingDefaultBreakdownError(widget) : null)
  )
}

type MappedFilterLookup =
  | { kind: 'mapped'; filter: DashboardFilter }
  | { kind: 'none' }
  | { kind: 'error'; error: string }

function findMappedTimeFilter(
  candidates: readonly DashboardFilter[],
  filterMap: Readonly<Record<string, string>>,
  hasTime: boolean,
  label: 'date_range' | 'grain',
): MappedFilterLookup {
  const mapped = candidates.filter((filter) => Object.hasOwn(filterMap, filter.id))
  if (mapped.length > 1) {
    return { kind: 'error', error: `filterMap binds more than one ${label} filter; map at most one` }
  }
  const first = mapped[0]
  if (!first) return { kind: 'none' }
  if (!hasTime) {
    const noun = label === 'date_range' ? 'date' : 'grain'
    return {
      kind: 'error',
      error: `filterMap binds ${noun} filter "${first.id}", but the metric has no timeColumn`,
    }
  }
  return { kind: 'mapped', filter: first }
}

function autoMatchDateFilter(
  dateFilters: readonly DashboardFilter[],
  timeColumn: string | null,
): DashboardFilter | null {
  const byCol = timeColumn !== null ? dateFilters.find((filter) => filter.id === timeColumn) : undefined
  const byPeriod = byCol ?? dateFilters.find((filter) => filter.id === 'period')
  const matched = byPeriod ?? (dateFilters.length === 1 ? dateFilters[0] : undefined)
  return matched ?? null
}

function findDateFilter(
  filters: readonly DashboardFilter[],
  filterMap: Readonly<Record<string, string>>,
  timeColumn: string | null,
  hasTime: boolean,
  hasPinnedPeriod: boolean,
): { ok: true; filter: DashboardFilter | null } | { ok: false; error: string } {
  const dateFilters = filters.filter((filter) => filter.type === 'date_range')
  const mapped = findMappedTimeFilter(dateFilters, filterMap, hasTime, 'date_range')
  if (mapped.kind === 'error') return { ok: false, error: mapped.error }
  if (mapped.kind === 'mapped') return { ok: true, filter: mapped.filter }
  if (hasPinnedPeriod || !hasTime || dateFilters.length === 0) return { ok: true, filter: null }
  return { ok: true, filter: autoMatchDateFilter(dateFilters, timeColumn) }
}

function findGrainFilter(
  filters: readonly DashboardFilter[],
  filterMap: Readonly<Record<string, string>>,
  hasTime: boolean,
  dateFilter: DashboardFilter | null,
): { ok: true; filter: DashboardFilter | null } | { ok: false; error: string } {
  const grainFilters = filters.filter((filter) => filter.type === 'grain')
  const mapped = findMappedTimeFilter(grainFilters, filterMap, hasTime, 'grain')
  if (mapped.kind === 'error') return { ok: false, error: mapped.error }
  if (mapped.kind === 'mapped') return { ok: true, filter: mapped.filter }
  if (!hasTime || grainFilters.length === 0) return { ok: true, filter: null }
  const following =
    dateFilter !== null ? grainFilters.find((filter) => filter.follows === dateFilter.id) : undefined
  const byGrain = following ?? grainFilters.find((filter) => filter.id === 'grain')
  const matched = byGrain ?? (grainFilters.length === 1 ? grainFilters[0] : undefined)
  return { ok: true, filter: matched ?? null }
}

function validateFilterMapKeys(
  filters: readonly DashboardFilter[],
  filterMap: Readonly<Record<string, string>>,
): string | null {
  const ids = new Set(filters.map((filter) => filter.id))
  for (const filterId of Object.keys(filterMap)) {
    if (!ids.has(filterId)) {
      const known = [...ids].sort().join(', ') || 'none'
      return `filterMap references unknown dashboard filter "${filterId}". Dashboard filters: ${known}.`
    }
  }
  return null
}

function bindDimensionFilters(
  filters: readonly DashboardFilter[],
  filterMap: Readonly<Record<string, string>>,
  allowedDimensions: readonly string[],
  isMultiLeg: boolean,
): { ok: true; dimensions: BoundDimensionFilter[] } | { ok: false; error: string } {
  const allowedSet = new Set(allowedDimensions)
  const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
  const bound: BoundDimensionFilter[] = []
  for (const filter of filters) {
    if (filter.type === 'date_range' || filter.type === 'grain') continue
    if (Object.hasOwn(filterMap, filter.id)) {
      const dimKey = filterMap[filter.id] ?? ''
      if (!allowedSet.has(dimKey)) {
        const msg = isMultiLeg
          ? `filterMap maps "${filter.id}" to "${dimKey}", which is not shared across every metric in this widget. Shared dimensions: ${hint}.`
          : `filterMap maps "${filter.id}" to unknown dimension "${dimKey}". Valid dimensions: ${hint}.`
        return { ok: false, error: msg }
      }
      bound.push({ filter, dimKey })
      continue
    }
    if (allowedSet.has(filter.id)) bound.push({ filter, dimKey: filter.id })
  }
  return { ok: true, dimensions: bound }
}

export function bindMetricFilters(
  widget: WidgetDef,
  filters: readonly DashboardFilter[],
  allowedDimensions: readonly string[],
  timeColumn: string | null,
  hasTime: boolean,
  isMultiLeg: boolean,
): { ok: true; bound: BoundMetricFilters } | { ok: false; error: string } {
  const filterMap = widget.filterMap ?? {}
  const mapProblem = validateFilterMapKeys(filters, filterMap)
  if (mapProblem !== null) return { ok: false, error: mapProblem }
  const date = findDateFilter(filters, filterMap, timeColumn, hasTime, widget.period !== undefined)
  if (!date.ok) return date
  const grain = findGrainFilter(filters, filterMap, hasTime, date.filter)
  if (!grain.ok) return grain
  const dims = bindDimensionFilters(filters, filterMap, allowedDimensions, isMultiLeg)
  if (!dims.ok) return dims
  return {
    ok: true,
    bound: {
      dateFilter: date.filter,
      grainFilter: grain.filter,
      dimensions: dims.dimensions,
    },
  }
}

export function effectiveWidgetGrain(
  widget: WidgetDef,
  metrics: readonly MetricDef[],
  bound: BoundMetricFilters,
  hasTime: boolean,
): { mode: 'filter'; filter: DashboardFilter } | { mode: 'fixed'; grain: Grain | 'auto' } | { mode: 'none' } {
  if (!hasTime) return { mode: 'none' }
  if (widget.grain === null) return { mode: 'none' }
  if (widget.grain !== undefined) return { mode: 'fixed', grain: widget.grain }
  if (widget.type === 'kpi') return { mode: 'none' }
  if (widget.type === 'pie' && widget.breakdown !== undefined) return { mode: 'none' }
  if (bound.grainFilter !== null) return { mode: 'filter', filter: bound.grainFilter }
  const inherited = metrics.map((m) => m.defaultGrain).find((g): g is Grain => g !== undefined)
  if (inherited !== undefined) return { mode: 'fixed', grain: inherited }
  return { mode: 'none' }
}

export interface FilterInputsTarget {
  ignoresFilters: IgnoresFilters
  bound: BoundMetricFilters
  defaultPeriod: string | null
  pinnedPeriod: boolean
  hasGrain: boolean
  fixedGrain: Grain | 'auto' | null
}

function filterPredicateOf(filter: DashboardFilter, raw: FilterValue | undefined): FilterPredicate | null {
  return conditionToPredicate(filter.type, Boolean(filter.multiple), raw)
}

function recordBoundedPeriod(
  key: string,
  period: string | null,
  today: Day,
  boundsByPlaceholder: Map<string, DayRange | Grain>,
  weekStart: Weekday,
): void {
  if (period === null || period === 'all_time' || parsePeriod(period).kind === 'problem') return
  boundsByPlaceholder.set(key, resolvePeriodRange(period, today, null, undefined, false, weekStart))
}

function resolveDateFilterInput(
  dateFilter: DashboardFilter | null,
  defaultPeriod: string | null,
  valueOf: (filter: DashboardFilter) => FilterValue | undefined,
  today: Day,
  referenced: string[],
  boundsByPlaceholder: Map<string, DayRange | Grain>,
  weekStart: Weekday,
): string | null {
  if (dateFilter === null) {
    recordBoundedPeriod('__period', defaultPeriod, today, boundsByPlaceholder, weekStart)
    return defaultPeriod
  }
  referenced.push(dateFilter.id)
  const raw = valueOf(dateFilter)
  const period = raw === undefined || raw === null || raw === '' ? 'all_time' : String(raw)
  if (period !== 'all_time') {
    const parsed = parsePeriod(period)
    if (parsed.kind === 'problem') {
      throw new Error(`Filter "${dateFilter.id}": ${parsed.problem}`)
    }
  }
  recordBoundedPeriod(dateFilter.id, period, today, boundsByPlaceholder, weekStart)
  return period
}

function resolveAutoGrain(
  target: FilterInputsTarget,
  choice: Extract<GrainChoice, { kind: 'auto' }>,
  period: string | null,
  valueOf: (filter: DashboardFilter) => FilterValue | undefined,
  today: Day,
  referenced: string[],
  weekStart: Weekday,
): Grain {
  if (!target.pinnedPeriod && choice.follows !== null) {
    referenced.push(choice.follows.id)
    const raw = valueOf(choice.follows)
    const followedPeriod = raw === undefined || raw === null || raw === '' ? 'all_time' : String(raw)
    if (followedPeriod !== 'all_time') {
      const parsed = parsePeriod(followedPeriod)
      if (parsed.kind === 'problem') {
        throw new Error(`Filter "${choice.follows.id}": ${parsed.problem}`)
      }
    }
    return autoGrain(periodValue(followedPeriod), today, weekStart)
  }
  return autoGrain(periodValue(period ?? 'all_time'), today, weekStart)
}

function resolveGrainFilterInput(
  target: FilterInputsTarget,
  filters: readonly DashboardFilter[],
  period: string | null,
  valueOf: (filter: DashboardFilter) => FilterValue | undefined,
  today: Day,
  referenced: string[],
  boundsByPlaceholder: Map<string, DayRange | Grain>,
  weekStart: Weekday,
): { grain: Grain | 'auto' | null; grainFilterId: string | null } {
  if (!target.hasGrain || target.fixedGrain !== null || target.bound.grainFilter === null) {
    return { grain: target.fixedGrain, grainFilterId: null }
  }
  const gf = target.bound.grainFilter
  referenced.push(gf.id)
  const chosen = valueOf(gf)
  const effectiveVal = chosen === undefined || chosen === null ? (gf.default ?? null) : chosen
  const choice = grainChoice(gf, [...filters], effectiveVal)
  const grain =
    choice.kind === 'fixed'
      ? choice.grain
      : resolveAutoGrain(target, choice, period, valueOf, today, referenced, weekStart)
  boundsByPlaceholder.set(gf.id, grain)
  return { grain, grainFilterId: gf.id }
}

export function collectFilterInputs(
  target: FilterInputsTarget,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  respectIgnoresFilters = true,
  weekStart: Weekday = MONDAY,
): MetricFilterInputs {
  const filterList = filters ?? []
  const activeIgnores: IgnoresFilters = respectIgnoresFilters ? target.ignoresFilters : false
  const effectiveValues = stripIgnoredFilterValues(activeIgnores, values)
  const { values: normalized, problems } = readFilterValues([...filterList], effectiveValues)
  const valueOf = (filter: DashboardFilter) => {
    if (Object.hasOwn(problems, filter.id)) throw new Error(problems[filter.id])
    return Object.hasOwn(normalized, filter.id) ? normalized[filter.id] : filter.default
  }
  const referenced: string[] = []
  const boundsByPlaceholder = new Map<string, DayRange | Grain>()
  const period = resolveDateFilterInput(
    target.bound.dateFilter,
    target.defaultPeriod,
    valueOf,
    today,
    referenced,
    boundsByPlaceholder,
    weekStart,
  )
  const { grain, grainFilterId } = resolveGrainFilterInput(
    target,
    filterList,
    period,
    valueOf,
    today,
    referenced,
    boundsByPlaceholder,
    weekStart,
  )
  const dimFilters: MetricFilterEntry[] = []
  for (const { filter, dimKey } of target.bound.dimensions) {
    referenced.push(filter.id)
    const predicate = filterPredicateOf(filter, valueOf(filter))
    if (predicate !== null) dimFilters.push({ key: dimKey, predicate })
  }
  return {
    period,
    grain,
    dimFilters,
    referenced: filterIgnoredIds(activeIgnores, [...new Set(referenced)].sort()),
    grainFilterId:
      grainFilterId !== null && isFilterIgnored(activeIgnores, grainFilterId) ? null : grainFilterId,
    boundsByPlaceholder,
  }
}
