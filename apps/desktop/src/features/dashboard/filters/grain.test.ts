import { expect, test } from 'bun:test'
import { finerGrain } from './grain-drill'
import {
  dateLabel,
  GRAIN_CHOICES,
  GRAIN_LABELS,
  grainChipLabel,
  grainLabel,
  inferGrain,
  resolvedGrain,
} from './grain'

test('the bar offers auto, then every grain from the finest to the coarsest', () => {
  expect(GRAIN_CHOICES[0]).toBe('auto')
  const grains = GRAIN_CHOICES.slice(1).filter((choice) => choice !== 'auto')
  expect<string[]>(grains.toSorted()).toEqual(Object.keys(GRAIN_LABELS).toSorted())
  for (const [i, grain] of grains.entries()) expect(finerGrain(grain)).toBe(grains[i - 1] ?? null)
})

test('a bucket is labelled by its grain, not printed as the truncated timestamp', () => {
  expect(grainLabel('2026-03-16 00:00:00', 'day')).toBe('Mar 16')
  expect(grainLabel('2026-03-16 00:00:00', 'week')).toBe('Mar 16')
  expect(grainLabel('2026-03-01 00:00:00', 'month')).toBe('Mar 2026')
  expect(grainLabel('2026-01-01 00:00:00', 'quarter')).toBe('Q1 2026')
  expect(grainLabel('2026-10-01 00:00:00', 'quarter')).toBe('Q4 2026')
  expect(grainLabel('2026-01-01 00:00:00', 'year')).toBe('2026')
})

test('date columns and ISO timestamps label the same way', () => {
  expect(grainLabel('2026-03-16', 'week')).toBe('Mar 16')
  expect(grainLabel('2026-03-16T00:00:00.000Z', 'month')).toBe('Mar 2026')
})

test('a month written as text labels like a month bucket', () => {
  expect(grainLabel('2026-08', 'month')).toBe('Aug 2026')
})

test('a chart without a grain filter finds the grain in its buckets', () => {
  expect(inferGrain(['2026-08', '2026-09', '2026-10'])).toBe('month')
  expect(inferGrain(['2026-08-01', '2026-09-01', '2026-10-01 00:00:00'])).toBe('month')
  expect(inferGrain(['2025-01-01', '2026-01-01'])).toBe('year')
  expect(inferGrain(['2026-01-01', '2026-04-01', '2026-07-01'])).toBe('quarter')
  expect(inferGrain(['2026-03-02', '2026-03-09', '2026-03-16'])).toBe('week')
  expect(inferGrain(['2026-03-02', '2026-03-03', '2026-03-05'])).toBe('day')
})

test('monthly buckets that happen to fall on quarter starts, one month apart, stay monthly', () => {
  expect(inferGrain(['2026-01-01', '2026-02-01', '2026-04-01'])).toBe('month')
})

test('quarter starts read as quarters only three or more in a row; sparse or too few are months', () => {
  expect(inferGrain(['2026-01-01', '2026-07-01', '2026-10-01'])).toBe('month')
  expect(inferGrain(['2026-01-01', '2026-04-01'])).toBe('month')
  expect(inferGrain(['2025-10-01', '2026-01-01', '2026-04-01'])).toBe('quarter')
})

test('values that are not all dates, or carry a time of day, have no grain', () => {
  expect(inferGrain(['Barbara', 'Ada'])).toBeNull()
  expect(inferGrain(['2026-03-02', 'Other'])).toBeNull()
  expect(inferGrain(['2026-03-02 14:05:00', '2026-03-03 09:00:00'])).toBeNull()
  expect(inferGrain([])).toBeNull()
})

test('nulls among the buckets are skipped', () => {
  expect(inferGrain(['2026-08', null, '2026-10'])).toBe('month')
})

test('a date in a table reads as a date, with the time only when it has one', () => {
  expect(dateLabel('2026-03-16')).toBe('Mar 16, 2026')
  expect(dateLabel('2026-03-16 00:00:00')).toBe('Mar 16, 2026')
  expect(dateLabel('2026-03-16T00:00:00.000Z')).toBe('Mar 16, 2026')
  expect(dateLabel('2026-03-16 14:05:09')).toBe('Mar 16, 2026, 14:05')
})

test('only a whole value that is a date is relabelled', () => {
  expect(dateLabel('2026-03-16-invoice')).toBeNull()
  expect(dateLabel('Deal #5243')).toBeNull()
  expect(dateLabel(42)).toBeNull()
  expect(dateLabel(null)).toBeNull()
})

test('a value that is not a date is shown as it is', () => {
  expect(grainLabel('Q1', 'quarter')).toBe('Q1')
  expect(grainLabel(null, 'day')).toBe('')
  expect(grainLabel(42, 'day')).toBe('42')
})

test('the chip reads "Auto (week)" once the engine has resolved the grain, and "Auto" before', () => {
  expect(grainChipLabel('auto', 'week')).toBe('Auto (week)')
  expect(grainChipLabel('auto', 'month')).toBe('Auto (month)')
  expect(grainChipLabel('auto', null)).toBe('Auto')
  expect(grainChipLabel('month', 'week')).toBe('Month')
  expect(grainChipLabel(null, 'week')).toBe('—')
  expect(grainChipLabel('hour', null)).toBe('—')
})

test('the resolved grain is the one the bucketed widgets ran with', () => {
  expect(resolvedGrain([{ grain: null }, { grain: 'week' }, { grain: 'week' }])).toBe('week')
  expect(resolvedGrain([{ grain: null }])).toBeNull()
  expect(resolvedGrain([])).toBeNull()
})
