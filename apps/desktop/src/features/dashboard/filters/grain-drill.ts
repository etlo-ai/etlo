import { bucketDay, bucketSpan, fixedPeriod, MONDAY, type Weekday } from '@etlo/calendar'
import { GRAIN_LABELS, grainLabel } from '~/features/dashboard/filters/grain'
import type { DashboardFilter, FilterValue, Grain } from '~/lib/engine'

interface BucketedResult {
  grain: Grain | null
  grainFilter: string | null
}

export interface GrainDrill {
  label: string
  values: Record<string, FilterValue>
}

const FINER: Record<Grain, Grain | null> = {
  year: 'quarter',
  quarter: 'month',
  month: 'week',
  week: 'day',
  day: null,
}

export const finerGrain = (grain: Grain) => FINER[grain]

function periodFilter(grainFilter: DashboardFilter, filters: DashboardFilter[]) {
  const dateFilters = filters.filter((filter) => filter.type === 'date_range')
  const followed = grainFilter.follows
  if (followed !== undefined) return dateFilters.find((filter) => filter.id === followed)
  return dateFilters.length === 1 ? dateFilters[0] : undefined
}

function bucketName(value: unknown, grain: Grain) {
  const label = grainLabel(value, grain)
  return grain === 'week' ? `week of ${label}` : label
}

export function grainDrill(
  value: unknown,
  result: BucketedResult,
  filters: DashboardFilter[],
  weekStart: Weekday = MONDAY,
): GrainDrill | null {
  if (result.grain === null || result.grainFilter === null) return null
  const finer = finerGrain(result.grain)
  if (finer === null) return null
  const grainFilter = filters.find((filter) => filter.id === result.grainFilter)
  if (!grainFilter) return null
  const period = periodFilter(grainFilter, filters)
  if (!period) return null
  const start = bucketDay(value)
  if (start === null) return null
  return {
    label: `See ${bucketName(value, result.grain)} by ${GRAIN_LABELS[finer].toLowerCase()}`,
    values: { [period.id]: fixedPeriod(bucketSpan(start, result.grain, weekStart)), [grainFilter.id]: finer },
  }
}
