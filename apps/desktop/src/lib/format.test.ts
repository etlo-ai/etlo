import { afterEach, describe, expect, test } from 'bun:test'
import { cellText, formatBytes, formatDate, formatPoints, formatValue, timeAgo } from './format'
import { formattingStore } from './formatting'

test('each format has its own default precision', () => {
  expect(formatValue(29_453_280.5, { format: 'currency' })).toBe('$29,453,281')
  expect(formatValue(0.3871, { format: 'percent' })).toBe('38.7%')
  expect(formatValue(1234.5678)).toBe('1,234.57')
})

test('decimals fix the digits after the point, padding where the value has fewer', () => {
  expect(formatValue(1234.5, { format: 'currency', decimals: 2 })).toBe('$1,234.50')
  expect(formatValue(0.3871, { format: 'percent', decimals: 0 })).toBe('39%')
  expect(formatValue(1234.5678, { decimals: 0 })).toBe('1,235')
  expect(formatValue(12, { decimals: 1 })).toBe('12.0')
})

test('the short form keeps one decimal, or none when no decimals are asked for', () => {
  expect(formatValue(29_453_280, { format: 'currency', compact: true })).toBe('$29.5M')
  expect(formatValue(29_453_280, { format: 'currency', compact: true, decimals: 0 })).toBe('$29M')
  expect(formatValue(1_431, { compact: true })).toBe('1.4K')
})

test('a unit follows the number, but not the dash for a missing value', () => {
  expect(formatValue(1_431, { unit: 'deals' })).toBe('1,431 deals')
  expect(formatValue(320, { unit: 'ms', compact: true })).toBe('320 ms')
  expect(formatValue(null, { unit: 'deals' })).toBe('—')
})

test('a decimal cell shows the digits of its scale', () => {
  expect(cellText(12.5, { kind: 'number', type: 'DECIMAL(10,2)' })).toBe('12.50')
  expect(cellText(1234.5, { kind: 'number', type: 'DECIMAL(18,4)' })).toBe('1,234.5000')
  expect(cellText(7, { kind: 'number', type: 'DECIMAL(5,0)' })).toBe('7')
  expect(cellText(1234.5678, { kind: 'number', type: 'DOUBLE' })).toBe('1,234.57')
})

test('a bytes cell shows its length and its first bytes in hex', () => {
  expect(cellText('\\x005cff', { kind: 'other', type: 'BLOB' })).toBe('3 bytes · 005cff')
  expect(cellText('\\x01', { kind: 'other', type: 'BLOB' })).toBe('1 byte · 01')
  expect(cellText('\\x', { kind: 'other', type: 'BLOB' })).toBe('0 bytes')
  expect(cellText(`\\x${'ab'.repeat(1024)}`, { kind: 'other', type: 'BLOB' })).toBe(
    `1,024 bytes · ${'ab'.repeat(8)}…`,
  )
  expect(cellText(`\\x${'ab'.repeat(999)}…`, { kind: 'other', type: 'BLOB' })).toBe(
    `999+ bytes · ${'ab'.repeat(8)}…`,
  )
  expect(cellText('\\xabc', { kind: 'other', type: 'BLOB' })).toBe('\\xabc')
})

test('a UUID and a time of day show as they are', () => {
  expect(cellText('550e8400-e29b-41d4-a716-446655440000', { kind: 'other', type: 'UUID' })).toBe(
    '550e8400-e29b-41d4-a716-446655440000',
  )
  expect(cellText('07:15:00.5', { kind: 'other', type: 'TIME' })).toBe('07:15:00.5')
})

const BuiltinNumberFormat = Intl.NumberFormat

afterEach(() => {
  Intl.NumberFormat = BuiltinNumberFormat
  formattingStore.resetForTest()
})

test('two values with the same options are formatted by one formatter', () => {
  let built = 0
  Intl.NumberFormat = new Proxy(BuiltinNumberFormat, {
    construct(target, args: ConstructorParameters<typeof Intl.NumberFormat>) {
      built++
      return new target(...args)
    },
  })
  const options = { format: 'currency', currency: 'XTS', decimals: 3 } as const
  expect(formatValue(1.5, options)).toBe(formatValue(1.5, options))
  formatValue(2.25, options)
  expect(built).toBe(1)
})

const NOON = Date.parse('2026-03-10T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const before = (ms: number) => new Date(NOON - ms).toISOString()

test('narrow relative time is the short form a row composes after its own verb', () => {
  expect(timeAgo(before(5 * MINUTE), NOON, 'narrow')).toBe('5m ago')
  expect(timeAgo(before(3 * HOUR), NOON, 'narrow')).toBe('3h ago')
  expect(timeAgo(before(5 * DAY), NOON, 'narrow')).toBe('5d ago')
  expect(`synced ${timeAgo(before(5 * MINUTE), NOON, 'narrow')}`).toBe('synced 5m ago')
})

test('long relative time spells the unit out and is the default', () => {
  expect(timeAgo(before(5 * MINUTE), NOON)).toBe('5 minutes ago')
  expect(timeAgo(before(HOUR), NOON, 'long')).toBe('1 hour ago')
  expect(timeAgo(before(5 * DAY), NOON, 'long')).toBe('5 days ago')
})

test('relative time is lower-case and carries no prefix in either style', () => {
  const moments = [
    null,
    undefined,
    before(10_000),
    before(50_000),
    before(HOUR),
    before(DAY),
    before(9 * DAY),
  ]
  for (const style of ['long', 'narrow'] as const) {
    for (const moment of moments) {
      const text = timeAgo(moment, NOON, style)
      expect(text).toBe(text.toLowerCase())
      expect(text).toMatch(/^(never|just now|yesterday|\d+ ?[a-z]+ ago)$/)
    }
  }
})

describe('formatBytes', () => {
  test('returns 0 B for zero, negative, and non-finite inputs', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-512)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
  })

  test('formats byte, kilobyte, megabyte, gigabyte, and terabyte magnitudes cleanly', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(12.4 * 1024 * 1024)).toBe('12.4 MB')
    expect(formatBytes(256 * 1024 * 1024)).toBe('256 MB')
    expect(formatBytes(2.5 * 1024 ** 3)).toBe('2.5 GB')
    expect(formatBytes(1.2 * 1024 ** 4)).toBe('1.2 TB')
  })
})

test('a change in a share reads in points, signed only when it moved', () => {
  expect(formatPoints(0.02)).toBe('+2.0 pts')
  expect(formatPoints(-0.014)).toBe('-1.4 pts')
  expect(formatPoints(0)).toBe('0.0 pts')
  expect(formatPoints(12.345)).toBe('+1,234.5 pts')
})

describe('formatting locale, time format, and default currency', () => {
  test('respects active locale and default currency unless overridden', () => {
    formattingStore.setDefaultCurrency('EUR')
    formattingStore.setLocale('de-DE')
    expect(formatValue(1234.56)).toBe('1.234,56')
    expect(formatValue(1234, { format: 'currency' })).toContain('€')
    expect(formatValue(1234, { format: 'currency', currency: 'GBP' })).toContain('£')
  })

  test('switches between 24-hour and 12-hour time formats', () => {
    formattingStore.setLocale('en-US')
    formattingStore.setTimeFormat('24h')
    expect(formatDate('2026-12-08T14:30:00Z', true)).toContain('14:30')
    formattingStore.setTimeFormat('12h')
    expect(formatDate('2026-12-08T14:30:00Z', true)).toMatch(/2:30.*PM/i)
  })
})
