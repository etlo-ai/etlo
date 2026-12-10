import {
  GRAINS,
  MONDAY,
  autoGrain,
  parsePeriod,
  type ComparisonKind,
  type Day,
  type Grain,
  type Weekday,
} from '@etlo/calendar'
import { periodValue, resolvePeriodRange, type DayRange } from '../shared/period-bounds.ts'
import {
  NUMBER_VALUE_OPS,
  TEXT_VALUE_OPS,
  type FilterPredicate,
  type FilterScalar,
} from '../shared/filter-predicates.ts'
import type {
  MetricFilterScalar,
  MetricFilterValue,
  MetricQueryOptions,
  SingleModelMetricDef,
} from '../shared/metrics.ts'
import type { Comparison } from '../shared/types.ts'
import type { LeafNarrowing, ResolvedFilter, ResolvedLeafLeg } from './leg-join.ts'

const MAX_FILTER_VALUES = 100
const MAX_FILTER_TEXT = 500
const GRAIN_INPUTS = [...GRAINS, 'auto'] as const
const TEXT_VALUE_OP_SET = new Set<string>(TEXT_VALUE_OPS)
const NUMBER_VALUE_OP_SET = new Set<string>(NUMBER_VALUE_OPS)

export class MetricQueryRefused extends Error {
  constructor(
    message: string,
    readonly validOptions?: { metrics?: string[]; dimensions?: string[]; grains?: readonly string[] },
  ) {
    super(message)
    this.name = 'MetricQueryRefused'
  }
}

export interface TimeCapability {
  subject: string
  missingMessage: (action: string) => string
  hasTime: boolean
}

export function singleTimeCapability(
  metric: SingleModelMetricDef,
  timeColumn: string | null,
): TimeCapability {
  return {
    subject: `metric "${metric.id}"`,
    hasTime: timeColumn !== null,
    missingMessage: (action) =>
      `Metric "${metric.id}" has no timeColumn on the metric or model "${metric.model}", so it cannot ${action}. Omit period/grain, pass period: "all_time", or declare timeColumn on the model or metric.`,
  }
}

export function multiLegTimeCapability(subject: string, leaves: readonly ResolvedLeafLeg[]): TimeCapability {
  const missing = leaves.filter((leaf) => leaf.timeColumn === null)
  const listed = missing.map((leaf) => `"${leaf.metric.id}" (model "${leaf.metric.model}")`).join(', ')
  return {
    subject,
    hasTime: missing.length === 0,
    missingMessage: (action) =>
      `${subject} cannot ${action} because input metric(s) ${listed} lack a timeColumn. Omit period/grain, pass period: "all_time", or declare timeColumn on every backing model or metric.`,
  }
}

export function resolvePeriod(
  defaultPeriod: string | undefined,
  options: MetricQueryOptions,
  time: TimeCapability,
): string | null {
  const raw = options.period === undefined ? (defaultPeriod ?? null) : options.period
  if (raw === null || raw === 'all_time') return raw
  const parsed = parsePeriod(raw)
  if (parsed.kind === 'problem') {
    throw new MetricQueryRefused(
      `Invalid period "${raw}" for ${time.subject}: ${parsed.problem}. Use a preset like "last_30_days", "this_month", "all_time", or a range like "2026-01-01..2026-03-31".`,
    )
  }
  if (!time.hasTime) {
    throw new MetricQueryRefused(time.missingMessage(`be filtered by period "${raw}"`))
  }
  return raw
}

export function resolveGrain(
  defaultGrain: Grain | undefined,
  options: MetricQueryOptions,
  period: string | null,
  time: TimeCapability,
  today: Day,
  weekStart: Weekday = MONDAY,
): Grain | null {
  const raw = options.grain === undefined ? (defaultGrain ?? null) : options.grain
  if (raw === null) return null
  if (!GRAIN_INPUTS.includes(raw)) {
    throw new MetricQueryRefused(
      `Invalid grain "${String(raw)}" for ${time.subject}. Valid grains: ${GRAIN_INPUTS.join(', ')}.`,
      { grains: GRAIN_INPUTS },
    )
  }
  if (!time.hasTime) {
    throw new MetricQueryRefused(time.missingMessage(`be grouped by grain "${raw}"`))
  }
  if (raw === 'auto') {
    return autoGrain(periodValue(period ?? 'all_time'), today, weekStart)
  }
  return raw
}

export function resolveBreakdownKey(
  subject: string,
  breakdown: string | undefined,
  allowedDimensions: readonly string[],
  isMultiLeg: boolean,
): string | null {
  if (breakdown === undefined) return null
  if (allowedDimensions.includes(breakdown)) return breakdown
  const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
  const message = isMultiLeg
    ? `Breakdown dimension "${breakdown}" is not shared by every leg of ${subject}. Shared dimensions across all legs: ${hint}.`
    : `Unknown breakdown dimension "${breakdown}" for ${subject}. Valid dimensions: ${hint}.`
  throw new MetricQueryRefused(message, { dimensions: [...allowedDimensions] })
}

function validateFilterScalar(key: string, value: unknown): MetricFilterScalar {
  if (typeof value === 'string') {
    if (value.length > MAX_FILTER_TEXT) {
      throw new MetricQueryRefused(`Filter "${key}" value exceeds ${MAX_FILTER_TEXT} characters.`)
    }
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  throw new MetricQueryRefused(
    `Invalid value for filter "${key}": expected a string, finite number, boolean, or non-empty list of them.`,
  )
}

function parseFilterValues(
  key: string,
  raw: MetricFilterValue,
): {
  values: MetricFilterScalar[]
  appliedValue: MetricFilterValue
} {
  const list = Array.isArray(raw) ? raw : [raw]
  if (list.length === 0) {
    throw new MetricQueryRefused(`Filter "${key}" must include at least one value.`)
  }
  if (list.length > MAX_FILTER_VALUES) {
    throw new MetricQueryRefused(`Filter "${key}" accepts at most ${MAX_FILTER_VALUES} values.`)
  }
  const values = list.map((item) => validateFilterScalar(key, item))
  const first = values[0]
  if (first === undefined) {
    throw new MetricQueryRefused(`Filter "${key}" must include at least one value.`)
  }
  return { values, appliedValue: Array.isArray(raw) ? values : first }
}

function validateFiniteBound(key: string, value: number | null): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MetricQueryRefused(`Filter "${key}" bound must be a finite number.`)
  }
  return value
}

function validateListPredicate(
  key: string,
  predicate: Extract<FilterPredicate, { kind: 'in' | 'exclude' }>,
): FilterPredicate {
  if (predicate.values.length === 0) {
    throw new MetricQueryRefused(`Filter "${key}" must include at least one value.`)
  }
  if (predicate.values.length > MAX_FILTER_VALUES) {
    throw new MetricQueryRefused(`Filter "${key}" accepts at most ${MAX_FILTER_VALUES} values.`)
  }
  const values: (FilterScalar | null)[] = predicate.values.map((item) =>
    item === null ? null : validateFilterScalar(key, item),
  )
  return { ...predicate, values }
}

function validateBetweenPredicate(
  key: string,
  predicate: Extract<FilterPredicate, { kind: 'between' }>,
): FilterPredicate {
  const min = validateFiniteBound(key, predicate.min)
  const max = validateFiniteBound(key, predicate.max)
  if (min === null && max === null) {
    throw new MetricQueryRefused(`Filter "${key}" between condition requires min or max.`)
  }
  if (min !== null && max !== null && min > max) {
    throw new MetricQueryRefused(`Filter "${key}" between min (${min}) cannot be greater than max (${max}).`)
  }
  return { kind: 'between', min, max }
}

function validateTextPredicate(
  key: string,
  predicate: Extract<FilterPredicate, { kind: 'text' }>,
): FilterPredicate {
  if (!TEXT_VALUE_OP_SET.has(predicate.op)) {
    throw new MetricQueryRefused(`Filter "${key}" has unknown text operator "${String(predicate.op)}".`)
  }
  if (typeof predicate.value !== 'string' || predicate.value.length === 0) {
    throw new MetricQueryRefused(`Filter "${key}" text value cannot be empty.`)
  }
  if (predicate.value.length > MAX_FILTER_TEXT) {
    throw new MetricQueryRefused(`Filter "${key}" value exceeds ${MAX_FILTER_TEXT} characters.`)
  }
  return predicate
}

function validateNumberPredicate(
  key: string,
  predicate: Extract<FilterPredicate, { kind: 'number' }>,
): FilterPredicate {
  if (!NUMBER_VALUE_OP_SET.has(predicate.op)) {
    throw new MetricQueryRefused(`Filter "${key}" has unknown number operator "${String(predicate.op)}".`)
  }
  if (typeof predicate.value !== 'number' || !Number.isFinite(predicate.value)) {
    throw new MetricQueryRefused(`Filter "${key}" value must be a finite number.`)
  }
  return predicate
}

function validatePredicate(key: string, predicate: FilterPredicate): FilterPredicate {
  switch (predicate.kind) {
    case 'in':
    case 'exclude':
      return validateListPredicate(key, predicate)
    case 'text':
      return validateTextPredicate(key, predicate)
    case 'number':
      return validateNumberPredicate(key, predicate)
    case 'between':
      return validateBetweenPredicate(key, predicate)
    case 'is_empty':
    case 'is_not_empty':
      return predicate
    default:
      throw new MetricQueryRefused(
        `Filter "${key}" has unknown predicate kind "${String((predicate as { kind?: unknown }).kind)}".`,
      )
  }
}

export type MetricFilterEntry =
  | { key: string; value: MetricFilterValue }
  | { key: string; predicate: FilterPredicate }

export type RawMetricFilters = Record<string, MetricFilterValue> | readonly MetricFilterEntry[]

function isFilterEntryList(raw: RawMetricFilters): raw is readonly MetricFilterEntry[] {
  return Array.isArray(raw)
}

function filterEntriesOf(
  raw: RawMetricFilters | undefined,
  extra: readonly MetricFilterEntry[] | undefined,
): MetricFilterEntry[] {
  const base: MetricFilterEntry[] =
    raw === undefined
      ? []
      : isFilterEntryList(raw)
        ? [...raw]
        : Object.entries(raw).map(([key, value]) => ({ key, value }))
  return extra ? [...base, ...extra] : base
}

export function resolveFilterList(
  subject: string,
  rawFilters: RawMetricFilters | undefined,
  allowedDimensions: readonly string[],
  isMultiLeg: boolean,
  extraFilters?: readonly MetricFilterEntry[],
): { resolved: ResolvedFilter[]; applied: Record<string, MetricFilterValue> } {
  const entries = filterEntriesOf(rawFilters, extraFilters)
  if (entries.length === 0) return { resolved: [], applied: {} }
  const allowedSet = new Set(allowedDimensions)
  const resolved: ResolvedFilter[] = []
  const applied: Record<string, MetricFilterValue> = {}
  for (const entry of entries) {
    if (!allowedSet.has(entry.key)) {
      const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
      const message = isMultiLeg
        ? `Filter dimension "${entry.key}" is not shared by every leg of ${subject}. Shared dimensions across all legs: ${hint}.`
        : `Unknown filter dimension "${entry.key}" for ${subject}. Valid dimensions: ${hint}.`
      throw new MetricQueryRefused(message, { dimensions: [...allowedDimensions] })
    }
    if ('predicate' in entry) {
      resolved.push({ key: entry.key, predicate: validatePredicate(entry.key, entry.predicate) })
      continue
    }
    const { values, appliedValue } = parseFilterValues(entry.key, entry.value)
    resolved.push({ key: entry.key, predicate: { kind: 'in', values } })
    applied[entry.key] = appliedValue
  }
  return { resolved, applied }
}

export function resolveComparison(
  compare: ComparisonKind | undefined,
  period: string | null,
  time: TimeCapability,
  today: Day,
  weekStart: Weekday = MONDAY,
): { comparison: Comparison; range: DayRange } | null {
  if (compare === undefined) return null
  if (!time.hasTime) {
    throw new MetricQueryRefused(time.missingMessage(`compute compare "${compare}"`))
  }
  if (period === null || period === 'all_time') {
    throw new MetricQueryRefused(
      `compare "${compare}" requires a bounded period (for example, "last_30_days" or "2026-01-01..2026-01-31"), not "${period ?? 'none'}".`,
    )
  }
  const range = resolvePeriodRange(period, today, compare, undefined, false, weekStart)
  if (range.from === null || range.to === null) {
    throw new MetricQueryRefused(
      `Period "${period}" does not have a bounded "${compare}" comparison span. Pick a bounded period such as "last_30_days" or "2026-01-01..2026-01-31".`,
    )
  }
  return { comparison: { kind: compare, from: range.from, to: range.to }, range }
}

export function assertValidPhysicalNarrowings(narrowings: readonly LeafNarrowing[] | undefined): void {
  const empty = narrowings?.find(
    (entry) => entry.physicalColumn !== undefined && entry.physicalColumn.trim() === '',
  )
  if (empty) {
    throw new MetricQueryRefused(
      `Invalid narrowing for "${empty.key}": physicalColumn must be a non-empty column name on the backing model.`,
    )
  }
}

export function assertSharedNarrowingsOnly(
  subject: string,
  narrowings: readonly LeafNarrowing[] | undefined,
  allowedDimensions: readonly string[],
): void {
  const bad = narrowings?.find((entry) => entry.physicalColumn !== undefined)
  if (!bad) return
  const hint = allowedDimensions.length > 0 ? allowedDimensions.join(', ') : 'none'
  throw new MetricQueryRefused(
    `Cannot narrow ${subject} by backing-model column "${bad.physicalColumn}": multi-leg queries only narrow on shared declared dimensions (${hint}).`,
    { dimensions: [...allowedDimensions] },
  )
}
