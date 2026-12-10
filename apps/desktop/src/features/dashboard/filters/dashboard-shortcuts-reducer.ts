import type { Day, StepDirection, Weekday } from '@etlo/calendar'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { stepPeriod } from '~/features/dashboard/filters/period-step'
import type { DashboardFilter, FilterValue, Grain } from '~/lib/engine'

export interface ShortcutKeyPress {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export interface DashboardShortcutContext {
  active: boolean
  filters: readonly DashboardFilter[]
  filterState: FilterState
  today: Day
  weekStart?: Weekday
}

export interface DashboardShortcutCommand {
  kind: 'set-filter'
  filterId: string
  value: FilterValue
}

const GRAIN_KEYS: Readonly<Record<string, Grain>> = {
  d: 'day',
  w: 'week',
  m: 'month',
  q: 'quarter',
  y: 'year',
}

function stepDirection(press: ShortcutKeyPress): StepDirection | null {
  if (press.key === '[') return 'back'
  if (press.key === ']') return 'forward'
  if (press.shiftKey && press.key === 'ArrowLeft') return 'back'
  if (press.shiftKey && press.key === 'ArrowRight') return 'forward'
  return null
}

function stepCommand(
  direction: StepDirection,
  context: DashboardShortcutContext,
): DashboardShortcutCommand | null {
  const filter = context.filters.find((candidate) => candidate.type === 'date_range')
  if (!filter) return null
  const explicit = context.filterState[filter.id]
  const current = explicit !== undefined ? explicit : (filter.default ?? 'all_time')
  const next = stepPeriod(current, direction, context.today, context.weekStart)
  return next === null ? null : { kind: 'set-filter', filterId: filter.id, value: next }
}

function grainCommand(grain: Grain, context: DashboardShortcutContext): DashboardShortcutCommand | null {
  const filter = context.filters.find((candidate) => candidate.type === 'grain')
  if (!filter) return null
  const explicit = context.filterState[filter.id]
  const current = explicit !== undefined ? explicit : (filter.default ?? null)
  if (current === grain) return null
  return { kind: 'set-filter', filterId: filter.id, value: grain }
}

export function dashboardShortcutCommand(
  press: ShortcutKeyPress,
  context: DashboardShortcutContext,
): DashboardShortcutCommand | null {
  if (!context.active || press.metaKey || press.ctrlKey || press.altKey) return null
  const direction = stepDirection(press)
  if (direction !== null) return stepCommand(direction, context)
  if (press.shiftKey) return null
  const grain = GRAIN_KEYS[press.key.toLowerCase()]
  return grain ? grainCommand(grain, context) : null
}
