import { addDays, dayOfParts, daysFrom, partsOf } from './day'
import { monthsSpan, spanOf, type Span } from './span'

export type StepDirection = 'back' | 'forward'

function wholeMonths(span: Span): number | null {
  const first = partsOf(span.first)
  const last = partsOf(span.last)
  if (first.date !== 1 || span.last !== dayOfParts(last.year, last.monthIndex + 1, 0)) return null
  return (last.year - first.year) * 12 + last.monthIndex - first.monthIndex + 1
}

export function stepSpan(span: Span, direction: StepDirection): Span {
  const sign = direction === 'back' ? -1 : 1
  const months = wholeMonths(span)
  if (months !== null) {
    const first = partsOf(span.first)
    return monthsSpan(first.year, first.monthIndex + sign * months, months)
  }
  const days = sign * (daysFrom(span.first, span.last) + 1)
  return spanOf(addDays(span.first, days), addDays(span.last, days))
}
