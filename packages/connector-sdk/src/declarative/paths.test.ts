import { describe, expect, test } from 'bun:test'
import { coerce } from './page-records.ts'
import { readPath } from './paths.ts'

const EVERY = Symbol('every element')
type PathKey = string | number | typeof EVERY

function readKeysOnce(path: string): PathKey[] | undefined {
  const keys: PathKey[] = []
  for (const segment of path.split('.')) {
    const match = /^([^[\]]*)((?:\[(?:\*|\d+)\])*)$/.exec(segment)
    if (!match) return undefined
    if (match[1]) keys.push(match[1])
    for (const [, index] of match[2]!.matchAll(/\[(\*|\d+)\]/g)) {
      keys.push(index === '*' ? EVERY : Number(index))
    }
  }
  return keys
}

function readByCopying(value: unknown, keys: readonly PathKey[]): unknown {
  const [key, ...rest] = keys
  if (key === undefined) return value
  if (key === EVERY) {
    if (!Array.isArray(value)) return undefined
    const read = value.map((item) => readByCopying(item, rest))
    if (!rest.includes(EVERY)) return read
    return read.flatMap((list) => (Array.isArray(list) ? list : []))
  }
  if (typeof key === 'number') return readByCopying(Array.isArray(value) ? value[key] : undefined, rest)
  const own =
    value !== null && typeof value === 'object' && Object.hasOwn(value, key)
      ? (value as Record<string, unknown>)[key]
      : undefined
  return readByCopying(own, rest)
}

function readParsingEachTime(value: unknown, path: string) {
  if (!path) return value
  const keys = readKeysOnce(path)
  return keys && readByCopying(value, keys)
}

const seeded = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

test('a path reads the same value as when it was parsed again for every read', () => {
  const random = seeded(30)
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const names = ['a', 'items', '__proto__', 'constructor', 'length', '0']
  const value = (depth: number): unknown => {
    const kind = depth > 3 ? Math.floor(random() * 3) : Math.floor(random() * 5)
    if (kind === 0) return pick([1, 'x', true, null, undefined, ''])
    if (kind === 1) return pick([[], {}, [1, 2]])
    if (kind === 2) return Math.floor(random() * 100)
    if (kind === 3) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1))
    return Object.fromEntries(names.filter(() => random() < 0.7).map((name) => [name, value(depth + 1)]))
  }
  const segment = () =>
    pick(['', ...names]) +
    Array.from({ length: Math.floor(random() * 3) }, () =>
      pick(['[*]', '[*]', '[0]', '[1]', '[12]', '[x]', '[']),
    ).join('')
  const path = () => Array.from({ length: 1 + Math.floor(random() * 3) }, segment).join('.')
  const cases = Array.from({ length: 5000 }, () => ({ value: value(0), path: path() }))
  expect(cases.filter((c) => readParsingEachTime(c.value, c.path) !== undefined).length).toBeGreaterThan(250)
  for (const { value: read, path: at } of cases) {
    expect([at, readPath(read, at)]).toStrictEqual([at, readParsingEachTime(read, at)])
    expect([at, readPath(read, at)]).toStrictEqual([at, readParsingEachTime(read, at)])
  }
})

describe('page record coercion', () => {
  test('a BIGINT given as text past 2^53 passes through as its digits, for the engine to type exactly', () => {
    expect(coerce('1311706813464461313', 'BIGINT')).toBe('1311706813464461313')
    expect(coerce('-1311706813464461313', 'BIGINT')).toBe('-1311706813464461313')
    expect(coerce('42', 'BIGINT')).toBe(42)
  })

  test('a DOUBLE given an integer past 2^53 passes its digits through, for the engine to land exactly or list as a misfit', () => {
    expect(coerce('9007199254740993', 'DOUBLE')).toBe('9007199254740993')
    expect(coerce('9007199254740991', 'DOUBLE')).toBe(9007199254740991)
    expect(coerce('1e300', 'DOUBLE')).toBe(1e300)
  })

  test('a fraction in a BIGINT column rounds half away from zero, as the engine casts it', () => {
    expect(coerce(2.5, 'BIGINT')).toBe(3)
    expect(coerce(-2.5, 'BIGINT')).toBe(-3)
    expect(coerce('2.5', 'BIGINT')).toBe(3)
    expect(coerce(2.4, 'BIGINT')).toBe(2)
  })

  test('number text is read in decimal notation only, so hex such as 0x10 is not a number', () => {
    expect(coerce('0x10', 'BIGINT')).toBeUndefined()
    expect(coerce('0x10', 'DOUBLE')).toBeUndefined()
    expect(coerce('0b11', 'DOUBLE')).toBeUndefined()
    expect(coerce('1e3', 'DOUBLE')).toBe(1000)
    expect(coerce(' -.5 ', 'DOUBLE')).toBe(-0.5)
  })
})
