import { describe, expect, test } from 'bun:test'
import { rawJson, type ColumnType } from '@etlo/connector-sdk'
import { coerce } from '@etlo/connector-sdk/declarative'
import { bytesText } from '../shared/bytes-text.ts'
import { requireKey, requireParentKey, typeRecord, type ChildKey } from './typing.ts'

describe('typing', () => {
  const typed = (type: ColumnType, value: unknown) => typeRecord([['c', type]], { c: value }, [])

  test('converts values to their column types', () => {
    expect(typed('BIGINT', '42').record.c).toBe(42)
    expect(typed('BIGINT', '9223372036854775807').record.c).toBe(9223372036854775807n)
    expect(typed('DOUBLE', '1.5').record.c).toBe(1.5)
    expect(typed('BOOLEAN', 'FALSE').record.c).toBe(false)
    expect(typed('TIMESTAMP', '2026-03-01T10:00:00.123456+02:00').record.c).toBe(
      BigInt(Date.UTC(2026, 2, 1, 8)) * 1000n + 123_456n,
    )
    expect(typed('TIMESTAMP', '2026-03-01 10:00').record.c).toBe(BigInt(Date.UTC(2026, 2, 1, 10)) * 1000n)
    expect(typed('DATE', '2026-03-01T23:00:00Z').record.c).toBe(Date.UTC(2026, 2, 1) / 86_400_000)
    expect(typed('JSON', { a: [1] }).record.c).toBe('{"a":[1]}')
    expect(typed('VARCHAR', 7).record.c).toBe('7')
    expect(typed('BIGINT', '').record).toEqual({ c: null, _sync_errors: null })
  })

  test('a time before 1970 lands on its own UTC day, and a year past 9999 is a misfit', () => {
    expect(typed('DATE', '1969-12-31T23:59:59.999999Z').record.c).toBe(-1)
    expect(typed('DATE', '1969-12-31T00:00:00Z').record.c).toBe(-1)
    expect(typed('TIMESTAMP', '1969-12-31T23:59:59.999999Z').record.c).toBe(-1n)
    const { record } = typed('TIMESTAMP', 253402300800000)
    expect(record.c).toBeNull()
    expect(JSON.parse(record._sync_errors as string)[0].error).toBe('TIMESTAMP: not a timestamp')
  })

  test('number text is read in decimal notation only, so 0x10 is a misfit rather than 16', () => {
    for (const type of ['BIGINT', 'DOUBLE'] as const) {
      const { record } = typed(type, '0x10')
      expect(record.c).toBeNull()
      expect(JSON.parse(record._sync_errors as string)).toEqual([
        { column: 'c', value: '0x10', error: `${type}: not a number` },
      ])
    }
    expect(typed('DOUBLE', '1e3').record.c).toBe(1000)
  })

  test('an integer a DOUBLE would round, past 2^53, is a misfit; one a DOUBLE holds exactly lands', () => {
    for (const value of [9007199254740993n, '9007199254740993', -9007199254740993n]) {
      const { record } = typed('DOUBLE', value)
      expect(record.c).toBeNull()
      expect(JSON.parse(record._sync_errors as string)).toEqual([
        {
          column: 'c',
          value: String(value),
          error: 'DOUBLE: rounds an integer past 2^53; declare the field integer',
        },
      ])
    }
    expect(typed('DOUBLE', 9007199254740991n).record.c).toBe(9007199254740991)
    expect(typed('DOUBLE', '-9007199254740991').record.c).toBe(-9007199254740991)
    expect(typed('DOUBLE', 18014398509481984n).record.c).toBe(18014398509481984)
  })

  test('an integer past 2^53 in a JSON column lands as its text, as a connector hands such an id over', () => {
    expect(typed('JSON', 1234567890123456789n).record).toEqual({
      c: '"1234567890123456789"',
      _sync_errors: null,
    })
    expect(typed('JSON', '1234567890123456789').record.c).toBe('"1234567890123456789"')
  })

  test('raw JSON text keeps integers past 2^53 and high-precision decimals verbatim, turns null to NULL, and records invalid JSON as a misfit', () => {
    expect(
      typed('JSON', rawJson('{"big": 12345678901234567890, "n": 0.1000000000000000055511151231257827}'))
        .record,
    ).toEqual({
      c: '{"big":12345678901234567890,"n":0.1000000000000000055511151231257827}',
      _sync_errors: null,
    })
    expect(typed('JSON', rawJson('[12345678901234567890.5]')).record.c).toBe('[12345678901234567890.5]')
    expect(typed('JSON', rawJson('null')).record).toEqual({ c: null, _sync_errors: null })
    expect(typed('JSON', { __etlo_raw_json: 'null' }).record).toEqual({
      c: '{"__etlo_raw_json":"null"}',
      _sync_errors: null,
    })
    const bad = typed('JSON', rawJson('{bad'))
    expect(bad.record.c).toBeNull()
    expect(bad.hasErrors).toBe(true)
  })

  test('a fraction is no boolean, so 2.5 in a BOOLEAN column is a misfit', () => {
    const { record } = typed('BOOLEAN', 2.5)
    expect(record.c).toBeNull()
    expect(JSON.parse(record._sync_errors as string)).toEqual([
      { column: 'c', value: '2.5', error: 'BOOLEAN: not a boolean' },
    ])
  })

  test("a fraction in a BIGINT column lands as the connector side's coerce gives it: rounded half away from zero", () => {
    for (const value of [2.5, -2.5, '2.5', 2.4, '-0.5', 1e3]) {
      const fromConnector = coerce(value, 'BIGINT')
      expect(typed('BIGINT', value).record.c).toBe(typed('BIGINT', fromConnector).record.c)
    }
    expect(typed('BIGINT', 2.5).record.c).toBe(3)
    expect(typed('BIGINT', -2.5).record.c).toBe(-3)
  })

  test('a value that does not fit becomes NULL and is listed in _sync_errors', () => {
    const { record, hasErrors } = typeRecord(
      [
        ['n', 'BIGINT'],
        ['d', 'DATE'],
        ['ok', 'VARCHAR'],
      ],
      { n: 'n/a', d: '2026-02-30', ok: 'fine' },
      [],
    )
    expect(hasErrors).toBe(true)
    expect(record.n).toBeNull()
    expect(record.d).toBeNull()
    expect(record.ok).toBe('fine')
    expect(JSON.parse(record._sync_errors as string)).toEqual([
      { column: 'n', value: 'n/a', error: 'BIGINT: not a number' },
      { column: 'd', value: '2026-02-30', error: 'DATE: not a date' },
    ])
  })

  test('misfits a row arrives with are listed before the values typing finds that do not fit', () => {
    const arrived = { column: 'points', value: 'lots', error: 'BIGINT: not a number' }
    const { record, hasErrors } = typeRecord(
      [
        ['points', 'BIGINT'],
        ['n', 'BIGINT'],
      ],
      { points: null, n: 'n/a', _sync_errors: [arrived] },
      [],
    )
    expect(hasErrors).toBe(true)
    expect(record.points).toBeNull()
    expect(JSON.parse(record._sync_errors as string)).toEqual([
      arrived,
      { column: 'n', value: 'n/a', error: 'BIGINT: not a number' },
    ])
  })

  test('a row whose misfits are its only bad values counts as having bad values', () => {
    const arrived = { column: 'c', value: 'x', error: 'BIGINT: not a number' }
    const { record, hasErrors } = typeRecord([['c', 'BIGINT']], { c: null, _sync_errors: [arrived] }, [])
    expect(hasErrors).toBe(true)
    expect(JSON.parse(record._sync_errors as string)).toEqual([arrived])
  })
})

describe('a key value that does not fit its key column', () => {
  const columns: [string, ColumnType][] = [
    ['id', 'BIGINT'],
    ['points', 'BIGINT'],
  ]

  test('throws, naming the column, its type and the value, and saying how to rebuild the table', () => {
    expect(() => typeRecord(columns, { id: 'abc', points: 1 }, ['id'])).toThrow(
      "The key column id is BIGINT, but a record's id is text, 'abc', which BIGINT can't hold (not a number). " +
        'Stored as NULL, the key would merge the record with every other one whose key did not fit, so the ' +
        'stream stopped and its tables keep what they had. If the API changed the key to another type, ' +
        'declare the column as that type and sync the stream once in overwrite mode, which rebuilds its ' +
        'tables in the declared types.',
    )
  })

  test('an id past int64 throws too', () => {
    expect(() => typeRecord(columns, { id: 18446744073709551615n }, ['id'])).toThrow(
      "a record's id is a number, 18446744073709551615, which BIGINT can't hold (out of range for BIGINT)",
    )
  })

  test('a key misfit the row arrived with throws too', () => {
    const arrived = { column: 'id', value: 'abc', error: 'BIGINT: not a number' }
    expect(() => typeRecord(columns, { id: null, _sync_errors: [arrived] }, ['id'])).toThrow(
      "a record's id is 'abc', which BIGINT can't hold (not a number)",
    )
  })

  test('a misfit outside the key still lands NULL in _sync_errors', () => {
    const { record } = typeRecord(columns, { id: 1, points: 'lots' }, ['id'])
    expect(record.points).toBeNull()
    expect(JSON.parse(record._sync_errors as string)).toEqual([
      { column: 'points', value: 'lots', error: 'BIGINT: not a number' },
    ])
  })
})

describe('a record whose key is null', () => {
  const columns: [string, ColumnType][] = [
    ['repository', 'VARCHAR'],
    ['number', 'BIGINT'],
    ['title', 'VARCHAR'],
  ]
  const key = ['repository', 'number']
  const keyed = (raw: Record<string, unknown>, keys = key, typedAs = columns) => {
    const { record } = typeRecord(typedAs, raw, keys)
    requireKey(record, keys)
    return record
  }

  test('throws when every key column is null or missing, naming the key', () => {
    expect(() => keyed({ repository: null, title: 'Draft' })).toThrow(
      "A record's key (repository, number) is null: the API sent no value for any of its columns. " +
        'Without a key the record would merge with every other keyless one into a single row, so the stream ' +
        'stopped and its tables keep what they had. Check that the connector reads the key from the field ' +
        'the API fills in.',
    )
  })

  test('an empty string in a number key is null too', () => {
    expect(() => keyed({ id: '' }, ['id'], [['id', 'BIGINT']])).toThrow("A record's key (id) is null")
  })

  test('a key with some of its columns null still types', () => {
    expect(keyed({ repository: 'acme/api', number: null, title: 'Draft' })).toMatchObject({
      repository: 'acme/api',
      number: null,
      title: 'Draft',
    })
  })

  test('a table without a key types a record of nulls', () => {
    expect(keyed({}, [])).toMatchObject({ repository: null, number: null, title: null })
  })

  test('a folded key, one column twice, is named once', () => {
    expect(() => keyed({}, ['repository', 'repository'])).toThrow("A record's key (repository) is null")
  })
})

describe("a child row whose parent key types to NULL in the child's column", () => {
  const childKey = (parentKey: string[], streamKey: string[]): ChildKey => ({
    table: 'issue_label',
    columns: [...new Set(parentKey)].map((column): [string, ColumnType] => [column, 'BIGINT']),
    parentKey,
    streamKey,
  })
  const childOf = (key: ChildKey, raw: Record<string, unknown>) =>
    typeRecord(key.columns, raw, key.parentKey).record

  test('throws where the parent row holds a value, naming the column, its type and the value', () => {
    const key = childKey(['issue_number'], ['number'])
    expect(() => requireParentKey(childOf(key, { issue_number: '' }), { number: '' }, key)).toThrow(
      "The child table issue_label's parent-key column issue_number is BIGINT, but its parent's number is '', " +
        'which BIGINT stores as NULL.',
    )
  })

  test('passes where the parent row holds NULL there too', () => {
    const key = childKey(['issue_number'], ['number'])
    expect(() => requireParentKey(childOf(key, { issue_number: null }), { number: null }, key)).not.toThrow()
  })

  test('a folded parent key passes while it holds the value of either key', () => {
    const key = childKey(['database_id', 'database_id'], ['database_id', 'id'])
    const child = childOf(key, { database_id: 5 })
    expect(() => requireParentKey(child, { database_id: null, id: 5 }, key)).not.toThrow()
    expect(() => requireParentKey(child, { database_id: 5, id: null }, key)).not.toThrow()
  })
})

describe('DECIMAL, UUID, BLOB and TIME values', () => {
  const typed = (type: ColumnType, value: unknown) => typeRecord([['c', type]], { c: value }, [])
  const misfitOf = (type: ColumnType, value: unknown) => {
    const { record } = typed(type, value)
    expect(record.c).toBeNull()
    return JSON.parse(record._sync_errors as string)[0].error
  }

  test('a decimal is its digits at its scale, a digit past the scale rounded half away from zero', () => {
    expect(typed('DECIMAL(5,2)', '-1.235').record.c).toBe(-124n)
    expect(typed('DECIMAL(5,2)', '1.234').record.c).toBe(123n)
    expect(typed('DECIMAL(5,2)', '.5').record.c).toBe(50n)
    expect(typed('DECIMAL(5,2)', 12n).record.c).toBe(1200n)
    expect(typed('DECIMAL(5,0)', '12E2').record.c).toBe(1200n)
    expect(typed('DECIMAL(5,2)', '0.004').record.c).toBe(0n)
  })

  test.each([
    ['DECIMAL(5,2)', '1000', 'DECIMAL(5,2): more than 3 digits before the decimal point'],
    ['DECIMAL(5,2)', '999.995', 'DECIMAL(5,2): more than 3 digits before the decimal point'],
    ['DECIMAL(38,9)', '1e999', 'DECIMAL(38,9): more than 29 digits before the decimal point'],
    ['DECIMAL(5,2)', 'NaN', 'DECIMAL(5,2): not a number'],
    ['DECIMAL(5,2)', Infinity, 'DECIMAL(5,2): not a number'],
    ['DECIMAL(5,2)', '1,5', 'DECIMAL(5,2): not a number'],
    ['UUID', '550e8400-e29b-41d4-a716-44665544000', 'UUID: not a UUID'],
    ['UUID', 42, 'UUID: not a UUID'],
    ['TIME', '24:00:01', 'TIME: out of range: 00:00:00 to 24:00:00'],
    ['TIME', '12:60', 'TIME: out of range: 00:00:00 to 24:00:00'],
    ['TIME', '12:00:00+02', 'TIME: not a time of day, as HH:MM[:SS[.ffffff]]'],
    ['BLOB', 'plain text', 'BLOB: not bytes: send a Uint8Array, or text as \\x and hex digits'],
    ['BLOB', '\\x0', 'BLOB: not bytes: send a Uint8Array, or text as \\x and hex digits'],
  ] as const)('%s takes %p as a misfit', (type, value, error) => {
    expect(misfitOf(type, value)).toBe(error)
  })

  test('a time keeps six fraction digits, and a UUID takes braces and no hyphens', () => {
    expect(typed('TIME', '00:00:00.0000019').record.c).toBe(1n)
    expect(typed('UUID', '{550E8400E29B41D4A716446655440000}').record.c).toBe(
      0x550e8400e29b41d4a716446655440000n,
    )
  })

  test('bytes as text are \\x and hex, as bytes in a JSON column are', () => {
    expect(typed('VARCHAR', new Uint8Array([10, 255])).record.c).toBe('\\x0aff')
    expect(typed('JSON', { b: new Uint8Array([1]) }).record.c).toBe('{"b":"\\\\x01"}')
  })

  test.each([
    ['UUID', 'not-a-uuid'],
    ['DECIMAL(5,2)', '1000'],
  ] as const)('a %s key that does not fit fails the stream', (type, value) => {
    expect(() => typeRecord([['id', type]], { id: value }, ['id'])).toThrow(
      `The key column id is ${type}, but a record's id is text, '${value}', which ${type} can't hold`,
    )
  })

  test('a decimal key with a digit past the scale fails the stream, since rounded it would land as another key', () => {
    expect(() => typeRecord([['id', 'DECIMAL(38,9)']], { id: '1.0000000001' }, ['id'])).toThrow(
      "a record's id is text, '1.0000000001', which DECIMAL(38,9) can't hold (more than 9 digits after the decimal point)",
    )
    expect(typeRecord([['id', 'DECIMAL(38,9)']], { id: '1.50000000000' }, ['id']).record.id).toBe(
      1_500_000_000n,
    )
  })
})

describe('a JSON column written without a replacer where none is needed', () => {
  const typed = (value: unknown) => typeRecord([['c', 'JSON']], { c: value }, [])

  const throughTheReplacer = (value: unknown) => {
    if (value === null || value === undefined || value === '') return { text: null }
    try {
      const text = JSON.stringify(value, (_key, each: unknown) => {
        if (typeof each === 'bigint') return String(each)
        return each instanceof Uint8Array ? bytesText(each) : each
      })
      return text === undefined ? { misfit: 'not JSON-serializable' } : { text }
    } catch (error) {
      return { misfit: (error as Error).message }
    }
  }

  const asWritten = (value: unknown) => {
    const { record } = typed(value)
    if (record._sync_errors === null) return { text: record.c }
    return { misfit: (JSON.parse(record._sync_errors as string)[0].error as string).replace(/^JSON: /, '') }
  }

  function seededRandom(seed: number) {
    let state = seed
    return () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
    }
  }

  function generatedValues(count: number) {
    const random = seededRandom(26)
    const pick = <T>(choices: readonly T[]) => choices[Math.floor(random() * choices.length)]!
    const leaf = (): unknown =>
      pick([
        () => Math.floor(random() * 1000),
        () => random() * 1e6,
        () => pick([Number.NaN, Infinity, -0, 1e21, 2 ** 53 + 2]),
        () => pick(['', 'open', 'ünïcode ☃', 'quote " and \\ backslash', '\u2028']),
        () => pick([true, false, null, undefined]),
        () => pick([1234567890123456789n, -5n, 0n]),
        () => new Uint8Array([1, 2, 255]),
        () => Buffer.from([7, 8]),
        () => new Date(Date.UTC(2026, 10, 27)),
        () => ({ toJSON: () => ({ big: 9n }) }),
        () => ({ toJSON: () => 'as text' }),
        () => () => 'a function',
      ])()
    const node = (depth: number): unknown => {
      if (depth === 0 || random() < 0.35) return leaf()
      if (random() < 0.5) return Array.from({ length: Math.floor(random() * 4) }, () => node(depth - 1))
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() * 4) }, (_, i) => [`k${i}`, node(depth - 1)]),
      )
    }
    return Array.from({ length: count }, () => node(4))
  }

  test('writes the same text, or the same misfit, as the replacer did, for every generated value', () => {
    for (const value of generatedValues(20_000)) {
      expect(asWritten(value)).toEqual(throughTheReplacer(value))
    }
  })

  test('a value nested deeper than the scan looks, and a value that holds itself, still go through the replacer', () => {
    let deep: unknown = { id: 1n }
    for (let i = 0; i < 100; i++) deep = [deep]
    expect(asWritten(deep)).toEqual(throughTheReplacer(deep))
    const cycle: Record<string, unknown> = { id: 1 }
    cycle.self = cycle
    expect(asWritten(cycle)).toEqual(throughTheReplacer(cycle))
  })
})
