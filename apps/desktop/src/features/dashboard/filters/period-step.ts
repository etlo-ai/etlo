import {
  fixedPeriod,
  MONDAY,
  parsePeriod,
  periodDays,
  stepSpan,
  type DatePreset,
  type Day,
  type StepDirection,
  type Weekday,
} from '@etlo/calendar'
import type { FilterValue } from '~/lib/engine'

export interface PresetGroup {
  heading: string
  presets: readonly Exclude<DatePreset, 'all_time'>[]
}

export const PRESET_GROUPS: readonly PresetGroup[] = [
  {
    heading: 'Rolling',
    presets: ['last_7_days', 'last_30_days', 'last_90_days', 'last_12_months', 'year_to_date'],
  },
  {
    heading: 'Calendar',
    presets: [
      'this_week',
      'last_week',
      'this_month',
      'last_month',
      'this_quarter',
      'last_quarter',
      'last_year',
    ],
  },
]

export function stepPeriod(
  value: FilterValue,
  direction: StepDirection,
  today: Day,
  weekStart: Weekday = MONDAY,
): string | null {
  if (typeof value !== 'string') return null
  const parsed = parsePeriod(value)
  if (parsed.kind === 'problem') return null
  const days = periodDays(parsed, today, weekStart)
  return days.kind === 'span' ? fixedPeriod(stepSpan(days, direction)) : null
}
