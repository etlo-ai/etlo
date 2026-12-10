import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf } from '../testing/harness.ts'
import {
  drifted,
  feed,
  misfits,
  nine,
  openWith,
  setMode,
  stored,
  sync,
  titled,
  titles,
  titleType,
} from './landing-fixtures.ts'

afterEach(cleanup)

describe('a column whose type changes between syncs', () => {
  test.each(['merge', 'append', 'append_history'] as const)(
    'in %s, a value that no longer fits the live column is NULL in _sync_errors, and the run names the column',
    async (mode) => {
      const engine = await openWith(titled('BIGINT'), mode)
      await sync(engine, titles(5))

      feed.stream = titled('VARCHAR')
      const changed = await sync(engine, titles('7', 'abc'))
      expect(changed.status).toBe('succeeded')
      expect(changed.warnings).toEqual([
        'issue.title: the connector now declares VARCHAR, but the table holds the column as BIGINT from an ' +
          "earlier sync, so a value that isn't BIGINT is stored as NULL and listed in _sync_errors. To store it as " +
          'VARCHAR, sync the stream once in overwrite mode, which rebuilds its tables.',
      ])
      expect(await titleType(engine)).toBe('BIGINT')
      const rows = await stored(engine)
      const last = rows.filter((row) => row.number === 2).at(-1)
      expect(last?.title).toBeNull()
      expect(misfits(last?.errors ?? null)).toEqual([
        { column: 'title', value: 'abc', error: 'BIGINT: not a number' },
      ])
      expect(rows.filter((row) => row.number === 1).map((row) => Number(row.title))).toContain(7)

      const again = await sync(engine, titles('8', 'xyz'))
      expect(again.status).toBe('succeeded')
    },
  )

  test('overwrite builds the table anew, in the declared type', async () => {
    const engine = await openWith(titled('BIGINT'), 'overwrite')
    await sync(engine, titles(5))
    feed.stream = titled('VARCHAR')
    const changed = await sync(engine, titles('abc'))
    expect(changed.status).toBe('succeeded')
    expect(changed.warnings).toEqual([])
    expect(await titleType(engine)).toBe('VARCHAR')
    expect(await stored(engine)).toEqual([{ number: 1, title: 'abc', errors: null }])
  })

  test.each([
    ['VARCHAR', 'DECIMAL(10,2)', '1.5', '1.50'],
    ['DECIMAL(10,2)', 'DECIMAL(4,3)', '1.5', '1.500'],
    ['DECIMAL(10,2)', 'BIGINT', '1.5', '2'],
    ['VARCHAR', 'UUID', '6ba7b810-9dad-11d1-80b4-00c04fd430c8', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['UUID', 'VARCHAR', 'abc', 'abc'],
    ['JSON', 'BLOB', '\\x00', '\\x00'],
    ['BLOB', 'TIME', '06:00', '06:00:00'],
    ['TIME', 'TIMESTAMP', '2026-01-01T00:00:00Z', '2026-01-01 00:00:00'],
  ] as const)('overwrite rebuilds a %s column as %s', async (from, to, value, text) => {
    const engine = await openWith(titled(from), 'overwrite')
    await sync(engine, { type: 'records', records: [] })
    feed.stream = titled(to)
    const changed = await sync(engine, titles(value))
    expect(changed.warnings).toEqual([])
    expect(await titleType(engine)).toBe(to)
    const [row] = await duckdbOf(engine).rows<{ title: string }>(
      `select title::varchar as title from test.issue`,
    )
    expect(row?.title).toBe(text)
  })

  test.each(drifted)(
    'a switch that lands in the old mode types a %s column as a normal sync would: %p',
    async (type, value, title, error) => {
      const engine = await openWith(titled(type), 'merge')
      await sync(engine, { type: 'records', records: [] })

      feed.stream = titled('VARCHAR')
      await setMode(engine, 'append_history')
      const web = { repository: 'acme/web', number: 9, title: value, user: { login: 'ada' } }
      await sync(
        engine,
        { type: 'records', records: [web] },
        { type: 'skipped', partition: { repository: 'acme/x' } },
      )
      expect(await nine(engine)).toEqual({
        title,
        misfits: error === null ? null : [{ column: 'title', value, error }],
      })
    },
  )

  test.each([
    ['BIGINT', 'JSON', { a: 1 }, '{"a":1}', 'BIGINT: not a number'],
    ['TIMESTAMP', 'VARCHAR', 'soon', 'soon', 'TIMESTAMP: not a timestamp'],
    ['BOOLEAN', 'DOUBLE', 2.5, '2.5', 'BOOLEAN: not a boolean'],
    ['DECIMAL(10,2)', 'VARCHAR', 'abc', 'abc', 'DECIMAL(10,2): not a number'],
    ['UUID', 'VARCHAR', 'abc', 'abc', 'UUID: not a UUID'],
  ] as const)('a %s column declared %s takes %p as a misfit', async (live, declared, value, text, error) => {
    const engine = await openWith(titled(live), 'merge')
    await sync(engine, { type: 'records', records: [] })
    feed.stream = titled(declared)
    const changed = await sync(engine, titles(value))
    expect(changed.status).toBe('succeeded')
    expect(changed.warnings).toHaveLength(1)
    expect(changed.warnings[0]).toStartWith(`issue.title: the connector now declares ${declared}`)
    const [row] = await stored(engine)
    expect(row?.title).toBeNull()
    expect(misfits(row?.errors ?? null)).toEqual([{ column: 'title', value: text, error }])
  })
})
