import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import { calendarDefaultMonth, evaluateDateRangeInputs } from '~/features/dashboard/filters/date-range-logic'

describe('evaluateDateRangeInputs', () => {
  test('treats empty inputs as clean but not submittable', () => {
    expect(evaluateDateRangeInputs('', '')).toEqual({
      fromDay: null,
      toDay: null,
      fromInvalid: false,
      toInvalid: false,
      canSubmit: false,
      periodValue: null,
    })
  })

  test('accepts a valid From date alone and submits a single-day range', () => {
    expect(evaluateDateRangeInputs('2026-11-15', '')).toEqual({
      fromDay: parseDay('2026-11-15'),
      toDay: null,
      fromInvalid: false,
      toInvalid: false,
      canSubmit: true,
      periodValue: '2026-11-15..2026-11-15',
    })
  })

  test('accepts valid From and To dates and trims surrounding spaces', () => {
    expect(evaluateDateRangeInputs(' 2026-11-01 ', ' 2026-11-30 ')).toEqual({
      fromDay: parseDay('2026-11-01'),
      toDay: parseDay('2026-11-30'),
      fromInvalid: false,
      toInvalid: false,
      canSubmit: true,
      periodValue: '2026-11-01..2026-11-30',
    })
  })

  test('marks malformed or impossible dates invalid without allowing submission', () => {
    const partial = evaluateDateRangeInputs('2026-11-', '2026-02-30')
    expect(partial.fromInvalid).toBe(true)
    expect(partial.toInvalid).toBe(true)
    expect(partial.canSubmit).toBe(false)
    expect(partial.periodValue).toBeNull()
  })

  test('marks To invalid when it precedes From', () => {
    const reversed = evaluateDateRangeInputs('2026-11-20', '2026-11-10')
    expect(reversed.fromInvalid).toBe(false)
    expect(reversed.toInvalid).toBe(true)
    expect(reversed.toDay).toBeNull()
    expect(reversed.canSubmit).toBe(false)
    expect(reversed.periodValue).toBeNull()
  })
})

describe('calendarDefaultMonth', () => {
  const today = parseDay('2026-11-30')!

  test('anchors to the selected From date when valid', () => {
    const month = calendarDefaultMonth('2026-05-12', today, 2)
    expect(month?.getFullYear()).toBe(2026)
    expect(month?.getMonth()).toBe(4)
  })

  test('shows previous month and current month side-by-side when 2 months are shown and From is empty', () => {
    const month = calendarDefaultMonth('', today, 2)
    expect(month?.getFullYear()).toBe(2026)
    expect(month?.getMonth()).toBe(9)
  })

  test('handles January wraparound to December of the previous year for 2-month view', () => {
    const jan = parseDay('2026-01-15')!
    const month = calendarDefaultMonth('', jan, 2)
    expect(month?.getFullYear()).toBe(2025)
    expect(month?.getMonth()).toBe(11)
  })

  test('shows the current month when collapsed to 1 month and From is empty', () => {
    const month = calendarDefaultMonth('', today, 1)
    expect(month?.getFullYear()).toBe(2026)
    expect(month?.getMonth()).toBe(10)
  })
})
