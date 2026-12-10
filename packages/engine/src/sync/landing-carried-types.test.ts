import { afterEach, describe, expect, test } from 'bun:test'
import type { ColumnType, JsonSchemaProperty, ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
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
  test('overwrite carries a skipped partition over, its values that no longer fit NULL in _sync_errors', async () => {
    const engine = await openWith(titled('VARCHAR'), 'overwrite')
    const web = { repository: 'acme/web', number: 9, title: 'abc', user: { login: 'ada' } }
    await sync(engine, titles('5'), { type: 'records', records: [web] })

    feed.stream = titled('BIGINT')
    const changed = await sync(engine, titles('6'), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(changed.status).toBe('succeeded')
    expect(await titleType(engine)).toBe('BIGINT')
    const rows = await stored(engine)
    expect(rows.map(({ number, title }) => [number, title === null ? null : Number(title)])).toEqual([
      [1, 6],
      [9, null],
    ])
    expect(misfits(rows[1]!.errors)).toEqual([
      { column: 'title', value: 'abc', error: 'BIGINT: not a number' },
    ])
  })

  test('overwrite carries a skipped partition from a table without _sync_errors through a type change, its misfits listed', async () => {
    const engine = await openWith(titled('VARCHAR'), 'overwrite')
    const web = { repository: 'acme/web', number: 9, title: 'abc', user: { login: 'ada' } }
    await sync(engine, titles('5'), { type: 'records', records: [web] })
    await duckdbOf(engine).write((conn) => conn.run(`alter table test.issue drop column _sync_errors`))

    feed.stream = titled('BIGINT')
    const changed = await sync(engine, titles('6'), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(changed.error).toBeUndefined()
    const rows = await stored(engine)
    expect(rows.map(({ number, title }) => [number, title === null ? null : Number(title)])).toEqual([
      [1, 6],
      [9, null],
    ])
    expect(misfits(rows[1]!.errors)).toEqual([
      { column: 'title', value: 'abc', error: 'BIGINT: not a number' },
    ])
  })

  test.each(drifted)(
    'overwrite carries %s over as a normal sync types it: %p',
    async (type, value, title, error) => {
      const engine = await openWith(titled('VARCHAR'), 'overwrite')
      const web = { repository: 'acme/web', number: 9, title: value, user: { login: 'ada' } }
      await sync(engine, titles('5'), { type: 'records', records: [web] })

      feed.stream = titled(type)
      await sync(engine, titles(null), { type: 'skipped', partition: { repository: 'acme/web' } })
      expect(await nine(engine)).toEqual({
        title,
        misfits: error === null ? null : [{ column: 'title', value, error }],
      })
    },
  )

  test('overwrite carries over every row of a partition larger than the rows retyped at once', async () => {
    const engine = await openWith(titled('VARCHAR'), 'overwrite')
    const count = 25_000
    const web = Array.from({ length: count }, (_, i) => ({
      repository: 'acme/web',
      number: i + 1,
      title: String(i + 1),
      user: { login: 'ada' },
    }))
    await sync(engine, titles('5'), { type: 'records', records: web })

    feed.stream = titled('BIGINT')
    await sync(engine, titles('6'), { type: 'skipped', partition: { repository: 'acme/web' } })
    const [carried] = await duckdbOf(engine).rows<{ typed: number; matching: number; misfits: number }>(
      `select count(title)::int as typed, count(*) filter (where title = number)::int as matching,
         count(_sync_errors)::int as misfits
       from test.issue where repository = 'acme/web'`,
    )
    expect(carried).toEqual({ typed: count, matching: count, misfits: 0 })
  })

  describe('a stream with a field named rowid', () => {
    const withRowid = (type: ColumnType): StreamSchema => {
      const stream = titled(type)
      const rowid: JsonSchemaProperty = { type: ['null', 'string'] }
      const properties = { ...stream.jsonSchema?.properties, rowid }
      return {
        ...stream,
        columns: { ...stream.columns, rowid: 'VARCHAR' },
        jsonSchema: { type: 'object', properties },
      }
    }
    const web: ReadMessage = {
      type: 'records',
      records: ['duplicate', '5', '5', '6'].map((rowid, i) => ({
        repository: 'acme/web',
        number: 9 + i,
        title: String(i + 1),
        rowid,
        user: { login: 'ada' },
      })),
    }
    const webRows = async (engine: Engine) => {
      const rows = await duckdbOf(engine).rows<{ row: string }>(
        `select concat_ws(' ', number, title, rowid) as row from test.issue
         where repository = 'acme/web' order by number`,
      )
      return rows.map(({ row }) => row)
    }
    const typedWeb = ['9 1 duplicate', '10 2 5', '11 3 5', '12 4 6']

    test('overwrite carries a skipped partition over through a type change', async () => {
      const engine = await openWith(withRowid('VARCHAR'), 'overwrite')
      await sync(engine, titles('5'), web)

      feed.stream = withRowid('BIGINT')
      const changed = await sync(engine, titles('6'), {
        type: 'skipped',
        partition: { repository: 'acme/web' },
      })
      expect(changed.status).toBe('succeeded')
      expect(await webRows(engine)).toEqual(typedWeb)
    })

    test('a switch that lands in the old mode types its rows through a type change', async () => {
      const engine = await openWith(withRowid('BIGINT'), 'merge')
      await sync(engine, { type: 'records', records: [] })

      feed.stream = withRowid('VARCHAR')
      await setMode(engine, 'append_history')
      const changed = await sync(engine, web, { type: 'skipped', partition: { repository: 'acme/x' } })
      expect(changed.status).toBe('succeeded')
      expect(await webRows(engine)).toEqual(typedWeb)
    })
  })

  test('overwrite carries an id past 2^53 from BIGINT to JSON as a normal sync lands it', async () => {
    const id = '1234567890123456789'
    const engine = await openWith(titled('BIGINT'), 'overwrite')
    const web = { repository: 'acme/web', number: 9, title: id, user: { login: 'ada' } }
    await sync(engine, titles('5'), { type: 'records', records: [web] })

    feed.stream = titled('JSON')
    await sync(engine, titles(id), { type: 'skipped', partition: { repository: 'acme/web' } })
    const rows = await duckdbOf(engine).rows<{ title: string; errors: string | null }>(
      `select title::varchar as title, _sync_errors as errors from test.issue order by number`,
    )
    expect(rows).toEqual([
      { title: `"${id}"`, errors: null },
      { title: `"${id}"`, errors: null },
    ])
  })

  test.each([
    ['VARCHAR', '12.345', 'DECIMAL(10,2)', '12.35', null],
    ['DECIMAL(10,2)', '12.5', 'DECIMAL(12,4)', '12.5000', null],
    ['DECIMAL(12,4)', '1.2345', 'DECIMAL(10,2)', '1.23', null],
    ['DOUBLE', 0.1, 'DECIMAL(10,2)', '0.10', null],
    ['DECIMAL(10,2)', '7.25', 'VARCHAR', '7.25', null],
    ['DECIMAL(10,2)', '7.25', 'DOUBLE', '7.25', null],
    ['VARCHAR', '550E8400-E29B-41D4-A716-446655440000', 'UUID', '550e8400-e29b-41d4-a716-446655440000', null],
    ['VARCHAR', 'nope', 'UUID', null, 'UUID: not a UUID'],
    ['UUID', '550e8400-e29b-41d4-a716-446655440000', 'VARCHAR', '550e8400-e29b-41d4-a716-446655440000', null],
    ['BLOB', '\\x0aff', 'VARCHAR', '\\x0aff', null],
    ['VARCHAR', '\\x0aff', 'BLOB', '\\x0A\\xFF', null],
    ['VARCHAR', '07:15', 'TIME', '07:15:00', null],
    ['TIME', '07:15:00.5', 'VARCHAR', '07:15:00.5', null],
  ] as const)(
    'overwrite carries a skipped partition from %s %p to %s as a normal sync lands it',
    async (from, value, to, title, error) => {
      const engine = await openWith(titled(from), 'overwrite')
      const web = { repository: 'acme/web', number: 9, title: value, user: { login: 'ada' } }
      await sync(engine, titles(), { type: 'records', records: [web] })

      feed.stream = titled(to)
      const changed = await sync(engine, titles(), { type: 'skipped', partition: { repository: 'acme/web' } })
      expect(changed.status).toBe('succeeded')
      expect(await titleType(engine)).toBe(to)
      const stored = await nine(engine)
      expect(stored.title).toBe(title)
      expect(stored.misfits).toEqual(
        error === null ? null : [expect.objectContaining({ column: 'title', error })],
      )
    },
  )
})
