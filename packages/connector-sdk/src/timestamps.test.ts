import { afterEach, beforeEach, expect, test } from 'bun:test'
import { canonicalUtcMicros, parsedTextMicros, textMs, timestampMicros, timestampText } from './timestamps.ts'

const zoneInEffect = Intl.DateTimeFormat().resolvedOptions().timeZone
beforeEach(() => {
  process.env.TZ = 'America/New_York'
})
afterEach(() => {
  process.env.TZ = zoneInEffect
})

test('a date-time without an offset is UTC, to the microsecond', () => {
  expect(timestampText('2026-01-01T10:00:00.123456')).toBe('2026-01-01T10:00:00.123456Z')
  expect(textMs('2026-01-01T10:00:00')).toBe(Date.UTC(2026, 0, 1, 10))
  expect(timestampText('2026-01-01 10:00:00')).toBe('2026-01-01T10:00:00.000000Z')
  expect(textMs('2026-01-01 10:00:00')).toBe(Date.UTC(2026, 0, 1, 10))
})

test('text in another format lands when it names its zone, as RFC 2822 does', () => {
  expect(timestampText('Thu, 01 Jan 2026 10:00:00 GMT')).toBe('2026-01-01T10:00:00.000000Z')
  expect(timestampText('Thu, 01 Jan 2026 10:00:00 +0100')).toBe('2026-01-01T09:00:00.000000Z')
  expect(textMs('Thu, 01 Jan 2026 10:00:00 GMT')).toBe(Date.UTC(2026, 0, 1, 10))
})

test('text in another format without a zone is not a time, since only the machine could say which instant it is', () => {
  expect(timestampText('01/01/2026 10:00')).toBeUndefined()
  expect(timestampText('Thu, 01 Jan 2026 10:00:00')).toBeUndefined()
  expect(textMs('01/01/2026 10:00')).toBeUndefined()
})

test('a time is microseconds since the epoch, and only in years 0000 to 9999, which canonical text can write', () => {
  expect(timestampMicros('2026-01-01T10:00:00.123456Z')).toBe(
    BigInt(Date.UTC(2026, 0, 1, 10)) * 1000n + 123_456n,
  )
  expect(timestampMicros('1969-12-31T23:59:59.999999Z')).toBe(-1n)
  expect(timestampText('0000-01-01T00:00:00Z')).toBe('0000-01-01T00:00:00.000000Z')
  expect(timestampText('9999-12-31T23:59:59.999999Z')).toBe('9999-12-31T23:59:59.999999Z')
  expect(timestampMicros('0000-01-01T00:00:00+01:00')).toBeUndefined()
  expect(timestampText('0000-01-01T00:00:00+01:00')).toBeUndefined()
  expect(timestampMicros('9999-12-31T23:59:59.999999-00:01')).toBeUndefined()
})

test('an ISO date that does not exist stays refused, zone or not', () => {
  expect(timestampText('2026-02-30')).toBeUndefined()
  expect(timestampText('2026-02-30T10:00:00Z')).toBeUndefined()
})

function seededRandom(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function generatedTimestamps(count: number) {
  const random = seededRandom(20261127)
  const pick = <T>(choices: readonly T[]) => choices[Math.floor(random() * choices.length)]!
  const upTo = (n: number) => Math.floor(random() * (n + 1))
  const padded = (n: number, width: number) => (random() < 0.03 ? String(n) : String(n).padStart(width, '0'))
  const year = () =>
    random() < 0.3
      ? pick([0, 1, 4, 100, 1600, 1900, 1969, 1970, 2000, 2024, 2100, 2400, 9999, 10000])
      : upTo(9999)
  const texts: string[] = []
  for (let i = 0; i < count; i++) {
    const leapDay = random() < 0.1
    const date = `${padded(year(), 4)}-${leapDay ? '02' : padded(upTo(13), 2)}-${leapDay ? '29' : padded(upTo(32), 2)}`
    const fraction = pick([0, 0, 1, 2, 3, 3, 6, 6, 7, 9, 10])
    const digits = Array.from({ length: fraction }, () => upTo(9)).join('')
    const time = `${padded(upTo(24), 2)}:${padded(upTo(60), 2)}:${padded(upTo(60), 2)}${fraction ? pick(['.', '.', '.', ',']) + digits : ''}`
    const zone = pick(['Z', 'Z', 'Z', 'Z', 'z', '', '+01:00', '-05:30', '+0530', '-03', ' Z'])
    let text = random() < 0.1 ? date : `${date}${pick(['T', 'T', 'T', ' ', 't'])}${time}${zone}`
    if (random() < 0.1) {
      const at = upTo(text.length - 1)
      text = text.slice(0, at) + pick(['0', '9', 'a', 'Z', ':', '-', '.', ' ', '']) + text.slice(at + 1)
    }
    if (random() < 0.03) text = pick([' ', '\t']) + text
    if (random() < 0.03) text += pick([' ', 'Z', '0'])
    texts.push(text)
  }
  return texts
}

test('the fast path for canonical UTC text reads every text it takes exactly as the full parser does', () => {
  const texts = generatedTimestamps(10_000)
  let taken = 0
  for (const text of texts) {
    const fast = canonicalUtcMicros(text)
    if (fast === undefined) continue
    taken++
    expect({ text, micros: fast }).toEqual({ text, micros: parsedTextMicros(text)! })
  }
  expect(taken).toBeGreaterThan(texts.length / 10)
})

test('the fast path leaves to the full parser what it does not read itself', () => {
  for (const text of [
    '2026-02-30T10:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T10:00:00z',
    '2026-01-01 10:00:00Z',
    '2026-01-01T10:00:00,5Z',
    '2026-01-01T10:00:00.Z',
    '2026-01-01T10:00:00.1234567890Z',
    '2026-1-01T10:00:00Z',
    '2026-01-01T10:00:00+00:00',
    ' 2026-01-01T10:00:00Z',
    '1900-02-29',
  ]) {
    expect({ text, micros: canonicalUtcMicros(text) }).toEqual({ text, micros: undefined })
  }
  expect(canonicalUtcMicros('2024-02-29T23:59:59.9999999Z')).toBe(BigInt(Date.UTC(2024, 2, 1)) * 1000n - 1n)
  expect(canonicalUtcMicros('2000-02-29')).toBe(BigInt(Date.UTC(2000, 1, 29)) * 1000n)
})
