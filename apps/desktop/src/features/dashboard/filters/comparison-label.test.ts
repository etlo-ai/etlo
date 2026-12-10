import { expect, test } from 'bun:test'
import { comparisonLabel } from './comparison-label'

const previous = (from: string, to: string) => comparisonLabel({ kind: 'previous', from, to })

test('a KPI without a comparison placeholder keeps the bare badge', () => {
  expect(comparisonLabel(null)).toBe('vs previous period')
})

test('year_ago reads "vs last year" whether or not the dates make a calendar span', () => {
  expect(comparisonLabel({ kind: 'year_ago', from: '2025-10-01', to: '2025-10-23' })).toBe('vs last year')
  expect(comparisonLabel({ kind: 'year_ago', from: '2025-09-23', to: '2025-10-23' })).toBe('vs last year')
})

test('a whole calendar span is named by its month, quarter or year', () => {
  expect(previous('2026-09-01', '2026-10-01')).toBe('vs Sep')
  expect(previous('2026-07-01', '2026-10-01')).toBe('vs Q3')
  expect(previous('2025-01-01', '2026-01-01')).toBe('vs 2025')
})

test('a partial span lists its first and last day', () => {
  expect(previous('2026-09-01', '2026-09-18')).toBe('vs 1–17 Sep')
  expect(previous('2026-09-17', '2026-09-18')).toBe('vs 17 Sep')
  expect(previous('2026-08-24', '2026-09-23')).toBe('vs 24 Aug – 22 Sep')
  expect(previous('2025-12-24', '2026-01-23')).toBe('vs 24 Dec 2025 – 22 Jan 2026')
})

test('a narrow card names a partial span by its length rather than its dates', () => {
  const short = (from: string, to: string) => comparisonLabel({ kind: 'previous', from, to }, { short: true })
  expect(short('2025-11-11', '2026-02-09')).toBe('vs previous 90 days')
  expect(short('2026-09-17', '2026-09-18')).toBe('vs previous day')
  expect(short('2026-08-24', '2026-08-31')).toBe('vs previous week')
})

test('a narrow card keeps the names that are already short', () => {
  expect(comparisonLabel({ kind: 'previous', from: '2026-09-01', to: '2026-10-01' }, { short: true })).toBe(
    'vs Sep',
  )
  expect(comparisonLabel({ kind: 'year_ago', from: '2025-09-23', to: '2025-10-23' }, { short: true })).toBe(
    'vs last year',
  )
  expect(comparisonLabel(null, { short: true })).toBe('vs previous period')
})

test('under all time there is no comparison period and no badge text, for either kind', () => {
  expect(comparisonLabel({ kind: 'previous', from: null, to: null })).toBeNull()
  expect(comparisonLabel({ kind: 'year_ago', from: null, to: null })).toBeNull()
})
