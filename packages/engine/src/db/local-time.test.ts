import { describe, expect, test } from 'bun:test'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { parseTimezone } from '@etlo/calendar'
import { installLocalTimeFunctions } from './local-time.ts'

async function withMemoryDuckDB<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
  const instance = await DuckDBInstance.create(':memory:')
  const conn = await instance.connect()
  try {
    return await fn(conn)
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}

async function dayStartsIn(zone: string, days: string[]) {
  const timezone = parseTimezone(zone)!
  return withMemoryDuckDB(async (conn) => {
    await installLocalTimeFunctions(conn, timezone)
    const starts: string[] = []
    for (const day of days) {
      const reader = await conn.runAndReadAll(
        `select strftime(local_day_start(timestamptz '2000-01-01 00:00:00+00', '${day}'), '%Y-%m-%dT%H:%MZ') as start`,
      )
      starts.push(String(reader.getRowObjects()[0]!.start))
    }
    return starts
  })
}

describe('local_day_start', () => {
  test('where the clocks go back across midnight, the day starts at the first midnight', async () => {
    expect(await dayStartsIn('America/Havana', ['2026-11-01'])).toEqual(['2026-11-01T04:00Z'])
  })

  test('where midnight is skipped, or the clocks go back from it to the evening before, the day starts at its first moment', async () => {
    expect(await dayStartsIn('America/Havana', ['2026-03-08'])).toEqual(['2026-03-08T05:00Z'])
    expect(await dayStartsIn('America/Santiago', ['2026-09-06', '2026-04-05'])).toEqual([
      '2026-09-06T04:00Z',
      '2026-04-05T04:00Z',
    ])
  })

  test('on an ordinary day and on a change away from midnight, the day starts at midnight', async () => {
    expect(await dayStartsIn('America/New_York', ['2026-03-08', '2026-11-01', '2026-11-02'])).toEqual([
      '2026-03-08T05:00Z',
      '2026-11-01T04:00Z',
      '2026-11-02T05:00Z',
    ])
    expect(await dayStartsIn('Asia/Kolkata', ['2026-11-01'])).toEqual(['2026-10-31T18:30Z'])
    expect(await dayStartsIn('Europe/Berlin', ['2026-03-29', '2026-10-25'])).toEqual([
      '2026-03-28T23:00Z',
      '2026-10-24T22:00Z',
    ])
  })
})

describe('local_time fast-path equivalence', () => {
  const ZONES = [
    'UTC',
    'Europe/Copenhagen',
    'America/New_York',
    'America/Havana',
    'America/Santiago',
    'Asia/Kolkata',
    'Asia/Tokyo',
    'Australia/Lord_Howe',
    'Pacific/Chatham',
  ]

  test('matches DuckDB timezone() across UTC, fixed-offset, DST, half-hour, and out-of-window dates', async () => {
    await withMemoryDuckDB(async (conn) => {
      await conn.run("set global TimeZone = 'UTC'")
      await conn.run(`
        create table ts_grid as
        select timestamp '2014-12-30 00:00:00' + interval (i * 6) hour as ts
        from range(29_500) t(i)
        union all select timestamp '1950-06-15 12:34:56'
        union all select timestamp '2036-07-01 00:00:00'
        union all select null::timestamp
      `)
      for (const zone of ZONES) {
        const timezone = parseTimezone(zone)!
        await installLocalTimeFunctions(conn, timezone)
        const diffTs = await conn.runAndReadAll(`
          select count(*)::integer as n
          from ts_grid
          where local_time(ts) is distinct from cast(timezone('${zone}', cast(ts as timestamptz)) as timestamp)
        `)
        expect(Number(diffTs.getRowObjects()[0]!.n)).toBe(0)

        const diffDate = await conn.runAndReadAll(`
          select count(*)::integer as n
          from (values (date '2026-03-29'), (date '2026-11-01'), (null::date)) t(d)
          where local_time(d) is distinct from cast(d as timestamp)
        `)
        expect(Number(diffDate.getRowObjects()[0]!.n)).toBe(0)

        const diffTstz = await conn.runAndReadAll(`
          select count(*)::integer as n
          from (values
            (timestamptz '2026-03-29 00:59:59+00'),
            (timestamptz '2026-03-29 01:00:00+00'),
            (timestamptz '2026-10-25 01:30:00+00'),
            (null::timestamptz)
          ) t(v)
          where local_time(v) is distinct from cast(timezone('${zone}', v) as timestamp)
        `)
        expect(Number(diffTstz.getRowObjects()[0]!.n)).toBe(0)
      }
    })
  })

  test('stays accurate for TIMESTAMP, DATE, and TIMESTAMPTZ even when session TimeZone is not UTC', async () => {
    await withMemoryDuckDB(async (conn) => {
      await conn.run("set TimeZone = 'America/Los_Angeles'")
      await installLocalTimeFunctions(conn, parseTimezone('UTC')!)
      const utcRow = (
        await conn.runAndReadAll(`
          select
            strftime(local_time(timestamp '2026-06-01 10:00:00'), '%Y-%m-%d %H:%M:%S') as ts,
            strftime(local_time(date '2026-06-01'), '%Y-%m-%d %H:%M:%S') as d,
            strftime(local_time(timestamptz '2026-06-01 10:00:00+00'), '%Y-%m-%d %H:%M:%S') as tstz
        `)
      ).getRowObjects()[0]
      expect(utcRow).toEqual({
        ts: '2026-06-01 10:00:00',
        d: '2026-06-01 00:00:00',
        tstz: '2026-06-01 10:00:00',
      })

      await installLocalTimeFunctions(conn, parseTimezone('Europe/Copenhagen')!)
      const cphRow = (
        await conn.runAndReadAll(`
          select
            strftime(local_time(timestamp '2026-06-01 10:00:00'), '%Y-%m-%d %H:%M:%S') as ts,
            strftime(local_time(date '2026-06-01'), '%Y-%m-%d %H:%M:%S') as d,
            strftime(local_time(timestamptz '2026-06-01 10:00:00+00'), '%Y-%m-%d %H:%M:%S') as tstz
        `)
      ).getRowObjects()[0]
      expect(cphRow).toEqual({
        ts: '2026-06-01 12:00:00',
        d: '2026-06-01 00:00:00',
        tstz: '2026-06-01 12:00:00',
      })
    })
  })

  test('handles VARCHAR, sub-microsecond timestamps, aggregates, and untyped NULL identically to timezone()', async () => {
    await withMemoryDuckDB(async (conn) => {
      await conn.run("set global TimeZone = 'UTC'")
      await installLocalTimeFunctions(conn, parseTimezone('Europe/Copenhagen')!)
      const row = (
        await conn.runAndReadAll(`
          select
            strftime(local_time('2026-06-01 10:00:00'), '%Y-%m-%d %H:%M:%S') as text_utc,
            strftime(local_time('2026-06-01 10:00:00+02'), '%Y-%m-%d %H:%M:%S') as text_offset,
            strftime(local_time(timestamp_ms '2026-06-01 10:00:00'), '%Y-%m-%d %H:%M:%S') as ts_ms,
            strftime(local_time(timestamp_s '2026-06-01 10:00:00'), '%Y-%m-%d %H:%M:%S') as ts_s,
            local_time(null) as untyped_null,
            strftime(local_time(max(v)), '%Y-%m-%d %H:%M:%S') as agg_max
          from (values (timestamp '2026-01-15 10:00:00'), (timestamp '2026-06-01 10:00:00')) t(v)
        `)
      ).getRowObjects()[0]
      expect(row).toEqual({
        text_utc: '2026-06-01 12:00:00',
        text_offset: '2026-06-01 10:00:00',
        ts_ms: '2026-06-01 12:00:00',
        ts_s: '2026-06-01 12:00:00',
        untyped_null: null,
        agg_max: '2026-06-01 12:00:00',
      })
    })
  })
})

describe('local_week_start', () => {
  test('truncates weeks to Monday or Sunday consistently across week boundaries', async () => {
    await withMemoryDuckDB(async (conn) => {
      await installLocalTimeFunctions(conn, parseTimezone('UTC')!, 'monday')
      const mon = (
        await conn.runAndReadAll(`
          select
            strftime(local_week_start(timestamp '2026-12-06 15:00:00'), '%Y-%m-%d') as sun,
            strftime(local_week_start(timestamp '2026-12-07 00:00:00'), '%Y-%m-%d') as mon,
            strftime(local_week_start(timestamp '2026-12-12 23:59:59'), '%Y-%m-%d') as sat
        `)
      ).getRowObjects()[0]
      expect(mon).toEqual({ sun: '2026-11-30', mon: '2026-12-07', sat: '2026-12-07' })

      await installLocalTimeFunctions(conn, parseTimezone('UTC')!, 'sunday')
      const sun = (
        await conn.runAndReadAll(`
          select
            strftime(local_week_start(timestamp '2026-12-06 15:00:00'), '%Y-%m-%d') as sun,
            strftime(local_week_start(timestamp '2026-12-07 00:00:00'), '%Y-%m-%d') as mon,
            strftime(local_week_start(timestamp '2026-12-12 23:59:59'), '%Y-%m-%d') as sat
        `)
      ).getRowObjects()[0]
      expect(sun).toEqual({ sun: '2026-12-06', mon: '2026-12-06', sat: '2026-12-06' })
    })
  })
})
