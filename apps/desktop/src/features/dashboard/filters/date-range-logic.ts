import { parseDay, type Day } from '@etlo/calendar'
import { fromDay } from '~/components/date-picker'

export interface EvaluatedDateRange {
  fromDay: Day | null
  toDay: Day | null
  fromInvalid: boolean
  toInvalid: boolean
  canSubmit: boolean
  periodValue: string | null
}

function parseField(text: string): { trimmed: string; day: Day | null; invalid: boolean } {
  const trimmed = text.trim()
  if (trimmed === '') return { trimmed, day: null, invalid: false }
  const day = parseDay(trimmed)
  return { trimmed, day, invalid: day === null }
}

export function evaluateDateRangeInputs(fromText: string, toText: string): EvaluatedDateRange {
  const from = parseField(fromText)
  const to = parseField(toText)
  const reversed = from.day !== null && to.day !== null && to.day < from.day
  const toInvalid = to.invalid || reversed
  const validTo = toInvalid ? null : to.day
  const canSubmit = from.day !== null && !toInvalid
  return {
    fromDay: from.day,
    toDay: validTo,
    fromInvalid: from.invalid,
    toInvalid,
    canSubmit,
    periodValue: canSubmit ? `${from.day}..${validTo ?? from.day}` : null,
  }
}

export function calendarDefaultMonth(fromText: string, today: Day, months: 1 | 2): Date | undefined {
  const validFrom = parseDay(fromText.trim())
  if (validFrom !== null) return fromDay(validFrom)
  const anchor = fromDay(today)
  if (!anchor || months === 1) return anchor
  return new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1)
}
