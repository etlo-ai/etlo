import {
  MONDAY,
  addDays,
  bucketSpan,
  comparisonPeriod,
  fullComparisonPeriod,
  parsePeriod,
  periodDays,
  stepBucket,
  type ComparisonKind,
  type Day,
  type Grain,
  type Period,
  type PeriodValue,
  type Span,
  type Weekday,
} from '@etlo/calendar'

export interface DayRange {
  from: Day | null
  to: Day | null
}

export interface PeriodLookback {
  buckets: number
  grain: Grain
}

export function periodValue(text: string): PeriodValue {
  const parsed = parsePeriod(text)
  if (parsed.kind === 'problem') throw new Error(parsed.problem)
  return parsed
}

function sqlBounds(period: Period): DayRange {
  switch (period.kind) {
    case 'all-time':
      return { from: null, to: null }
    case 'since':
      return { from: period.first, to: null }
    case 'until':
      return { from: null, to: addDays(period.last, 1) }
    case 'span':
      return { from: period.first, to: addDays(period.last, 1) }
  }
}

function widenSpanStart(span: Span, lookback: PeriodLookback | undefined, weekStart: Weekday): Day {
  if (!lookback || lookback.buckets <= 0) return span.first
  const firstBucket = bucketSpan(span.first, lookback.grain, weekStart).first
  return stepBucket(firstBucket, lookback.grain, -lookback.buckets)
}

export function resolvePeriodRange(
  periodText: string,
  today: Day,
  kind: ComparisonKind | null,
  lookback: PeriodLookback | undefined,
  unclippedComparison: boolean,
  weekStart: Weekday = MONDAY,
): DayRange {
  const parsed = periodValue(periodText)
  if (kind !== null) {
    const compared = unclippedComparison
      ? fullComparisonPeriod(kind, parsed, today, weekStart)
      : comparisonPeriod(kind, parsed, today, weekStart)
    if (compared.kind !== 'span') return { from: null, to: null }
    return { from: widenSpanStart(compared, lookback, weekStart), to: addDays(compared.last, 1) }
  }
  const period = periodDays(parsed, today, weekStart)
  if (period.kind !== 'span') return sqlBounds(period)
  return { from: widenSpanStart(period, lookback, weekStart), to: addDays(period.last, 1) }
}
