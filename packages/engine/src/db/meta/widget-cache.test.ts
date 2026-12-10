import { afterEach, describe, expect, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { join } from 'node:path'
import type { QueryResult } from '../../shared/types.ts'
import { cleanup, metaOf, onCleanup, openTestEngine, owner, temporaryFolder } from '../../testing/harness.ts'
import { MetaDatabase, VARIANT_MARK } from './index.ts'
import { decodeCachedJson, decodeWidgetResult, encodeWidgetResult } from './widget-cache-codec.ts'

afterEach(cleanup)

async function openMeta() {
  const dir = await temporaryFolder('etlo-meta-widget-cache-')
  const path = join(dir, 'meta.sqlite')
  const meta = MetaDatabase.open(path)
  onCleanup(() => meta.close())
  return { meta, path }
}

describe('compressed columnar widget cache', () => {
  test('saves widget results as gzip-compressed columnar blobs and decodes them back identically', async () => {
    const { meta, path } = await openMeta()
    const result: QueryResult = {
      columns: [
        { name: 'id', type: 'INTEGER', kind: 'number' },
        { name: 'label', type: 'VARCHAR', kind: 'string' },
      ],
      rows: [
        { id: 1, label: 'alpha' },
        { id: 2, label: 'beta' },
      ],
    }

    meta.widgetCache.saveWidget({
      ref: 'dash/table',
      key: 'k1',
      result,
      computedAt: '2026-11-30T10:00:00.000Z',
      durationMs: 12,
    })

    expect(meta.widgetCache.hasCachedWidget('dash/table', 'k1')).toBe(true)
    expect(meta.widgetCache.hasCachedWidget('dash/table', 'wrong-key')).toBe(false)
    expect(meta.widgetCache.cachedWidget('dash/table', 'k1')).toEqual({
      ref: 'dash/table',
      key: 'k1',
      result,
      computedAt: '2026-11-30T10:00:00.000Z',
      durationMs: 12,
    })
    expect(meta.widgetCache.cachedWidget('dash/table', 'wrong-key')).toBeUndefined()

    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    const stored = raw
      .query<{ result: unknown; kind: string }, [string]>(
        'select result, typeof(result) as kind from widget_cache where widget_ref = ?',
      )
      .get('dash/table')
    expect(stored?.kind).toBe('blob')
    expect(stored?.result).toBeInstanceOf(Uint8Array)
    const bytes = stored!.result as Uint8Array<ArrayBuffer>
    expect(bytes[0]).toBe(0x1f)
    expect(bytes[1]).toBe(0x8b)
    const decoded = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))
    expect(decoded).toEqual({
      v: 2,
      columns: result.columns,
      values: [
        [1, 2],
        ['alpha', 'beta'],
      ],
    })
  })

  test('reads legacy uncompressed row-object JSON entries cleanly without invalidation', async () => {
    const { meta, path } = await openMeta()
    const legacyResult: QueryResult = {
      columns: [
        { name: 'day', type: 'DATE', kind: 'date' },
        { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        { name: 'active', type: 'BOOLEAN', kind: 'boolean' },
      ],
      rows: [
        { day: '2026-11-01', revenue: 42.5, active: true },
        { day: '2026-11-02', revenue: null, active: false },
      ],
    }

    const legacy = new Sqlite(path)
    onCleanup(() => legacy.close())
    legacy
      .query(
        'insert into widget_cache (widget_ref, key, result, computed_at, duration_ms) values (?, ?, ?, ?, ?)',
      )
      .run('dash/legacy', 'k-legacy', JSON.stringify(legacyResult), '2026-11-01T00:00:00.000Z', 34)

    expect(meta.widgetCache.cachedWidget('dash/legacy', 'k-legacy')).toEqual({
      ref: 'dash/legacy',
      key: 'k-legacy',
      result: legacyResult,
      computedAt: '2026-11-01T00:00:00.000Z',
      durationMs: 34,
    })

    meta.widgetCache.saveWidget({
      ref: 'dash/legacy',
      key: 'k-updated',
      result: legacyResult,
      computedAt: '2026-11-30T00:00:00.000Z',
      durationMs: 9,
    })
    const upgraded = legacy
      .query<{ kind: string }, [string]>(
        'select typeof(result) as kind from widget_cache where widget_ref = ?',
      )
      .get('dash/legacy')
    expect(upgraded?.kind).toBe('blob')
    expect(meta.widgetCache.cachedWidget('dash/legacy', 'k-updated')?.result).toEqual(legacyResult)
  })

  test('round-trips DuckDB results across all types through metaOf(engine).widgetCache', async () => {
    const engine = await openTestEngine()
    const cache = metaOf(engine).widgetCache
    const { truncated: _, ...queried } = await engine.query(
      owner,
      `select * from (values
        (
          1::integer,
          900719925474099::bigint,
          -3.14159::double,
          1234.56::decimal(10, 2),
          'hello, "world"\nline 2 🌍'::varchar,
          true::boolean,
          date '2026-02-28',
          timestamp '2026-02-28 14:35:09.123456',
          timestamptz '2026-02-28 14:35:09.123456+00',
          '\\xDE\\xAD\\xBE\\xEF\\x00'::blob,
          [1, null, 3],
          {'k': 'v', 'n': 7}
        ),
        (
          0::integer,
          -42::bigint,
          0.0::double,
          0.00::decimal(10, 2),
          ''::varchar,
          false::boolean,
          date '1970-01-01',
          timestamp '1970-01-01 00:00:00',
          timestamptz '1970-01-01 00:00:00+00',
          ''::blob,
          []::integer[],
          {'k': null, 'n': 0}
        ),
        (
          null::integer,
          null::bigint,
          null::double,
          null::decimal(10, 2),
          null::varchar,
          null::boolean,
          null::date,
          null::timestamp,
          null::timestamptz,
          null::blob,
          null::integer[],
          null::struct(k varchar, n integer)
        )
      ) as t(i, b, f, dec, s, flag, d, ts, tstz, raw_blob, list_col, struct_col)`,
    )

    cache.saveWidget({
      ref: 'dash/all-types',
      key: 'k-types',
      result: queried,
      computedAt: '2026-11-30T12:00:00.000Z',
      durationMs: 5,
    })

    expect(cache.cachedWidget('dash/all-types', 'k-types')?.result).toEqual(queried)
    expect(cache.refs()).toEqual(['dash/all-types'])
  })

  test('rejects malformed v2 columnar payloads whose column array count or row lengths do not match', async () => {
    const { meta, path } = await openMeta()
    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    const badColumnCount = Bun.gzipSync(
      JSON.stringify({
        v: 2,
        columns: [
          { name: 'a', type: 'INTEGER', kind: 'number' },
          { name: 'b', type: 'INTEGER', kind: 'number' },
        ],
        values: [[42]],
      }),
    )
    const badRowCount = Bun.gzipSync(
      JSON.stringify({
        v: 2,
        columns: [
          { name: 'a', type: 'INTEGER', kind: 'number' },
          { name: 'b', type: 'INTEGER', kind: 'number' },
        ],
        values: [[1, 2], [3]],
      }),
    )
    const insert = raw.query(
      'insert into widget_cache (widget_ref, key, result, computed_at, duration_ms) values (?, ?, ?, ?, ?)',
    )
    insert.run('dash/bad-cols', 'k1', badColumnCount, '2026-11-30T12:00:00.000Z', 1)
    insert.run('dash/bad-rows', 'k2', badRowCount, '2026-11-30T12:00:00.000Z', 1)

    expect(() => meta.widgetCache.cachedWidget('dash/bad-cols', 'k1')).toThrow(/Malformed columnar/)
    expect(() => meta.widgetCache.cachedWidget('dash/bad-rows', 'k2')).toThrow(/Malformed columnar/)
  })

  test('round-trips empty results and arbitrary JSON entries', async () => {
    const { meta } = await openMeta()
    const withColumns: QueryResult = {
      columns: [
        { name: 'id', type: 'INTEGER', kind: 'number' },
        { name: 'created_at', type: 'TIMESTAMP', kind: 'timestamp' },
      ],
      rows: [],
    }
    const empty: QueryResult = { columns: [], rows: [] }
    const arbitrary = { sql: 'select 1 as x', otherGrouped: true, nested: [null, false, { deep: 42 }] }

    meta.widgetCache.saveWidget({
      ref: 'dash/empty-rows',
      key: 'k1',
      result: withColumns,
      computedAt: '2026-11-30T12:00:00.000Z',
      durationMs: 1,
    })
    meta.widgetCache.saveWidget({
      ref: 'dash/no-columns',
      key: 'k2',
      result: empty,
      computedAt: '2026-11-30T12:00:00.000Z',
      durationMs: 1,
    })
    meta.widgetCache.saveJson({
      ref: 'explore:dash/w#abc',
      key: 'k-json',
      result: arbitrary,
      computedAt: '2026-11-30T12:00:00.000Z',
      durationMs: 8,
    })

    expect(meta.widgetCache.cachedWidget('dash/empty-rows', 'k1')?.result).toEqual(withColumns)
    expect(meta.widgetCache.cachedWidget('dash/no-columns', 'k2')?.result).toEqual(empty)
    expect(meta.widgetCache.cachedJson('explore:dash/w#abc', 'k-json')).toEqual({
      ref: 'explore:dash/w#abc',
      key: 'k-json',
      result: arbitrary,
      computedAt: '2026-11-30T12:00:00.000Z',
      durationMs: 8,
    })
  })

  test('refs() lists cached refs ascending, and pruneWidgets / forgetWidgets maintain them accurately', async () => {
    const { meta } = await openMeta()
    const result: QueryResult = { columns: [], rows: [] }
    const save = (ref: string, minute: number) =>
      meta.widgetCache.saveWidget({
        ref,
        key: 'k',
        result,
        computedAt: `2026-11-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
        durationMs: 1,
      })

    for (const [minute, ref] of [
      'e/w#a',
      'd/wx',
      'd/w2#a',
      'd/w',
      `d/w${VARIANT_MARK}a`,
      `d/w${VARIANT_MARK}b`,
      `d/w${VARIANT_MARK}c`,
      'd/filter:f',
    ].entries()) {
      save(ref, minute)
    }

    expect(meta.widgetCache.refs()).toEqual([
      'd/filter:f',
      'd/w',
      'd/w#a',
      'd/w#b',
      'd/w#c',
      'd/w2#a',
      'd/wx',
      'e/w#a',
    ])

    meta.widgetCache.pruneWidgets('d/w#', 2)
    expect(meta.widgetCache.refs()).toEqual([
      'd/filter:f',
      'd/w',
      'd/w#b',
      'd/w#c',
      'd/w2#a',
      'd/wx',
      'e/w#a',
    ])

    meta.widgetCache.forgetWidgets(['d/w', 'd/filter:f'])
    expect(meta.widgetCache.refs()).toEqual(['d/w2#a', 'd/wx', 'e/w#a'])

    meta.widgetCache.pruneWidgets('d/w2#', 0)
    expect(meta.widgetCache.refs()).toEqual(['d/wx', 'e/w#a'])
  })

  test('codec decodes compressed columnar bytes, JSON strings, and uncompressed UTF-8 payloads', () => {
    const sample: QueryResult = {
      columns: [
        { name: 'a', type: 'INTEGER', kind: 'number' },
        { name: 'b', type: 'VARCHAR', kind: 'string' },
      ],
      rows: [
        { a: 10, b: 'one' },
        { a: null, b: 'two' },
      ],
    }

    expect(decodeWidgetResult(encodeWidgetResult(sample))).toEqual(sample)
    expect(decodeWidgetResult(JSON.stringify(sample))).toEqual(sample)
    expect(decodeWidgetResult(new TextEncoder().encode(JSON.stringify(sample)))).toEqual(sample)
    expect(decodeCachedJson(JSON.stringify({ ok: true }))).toEqual({ ok: true })
  })

  test('dashboardWidgetDurations returns default-filter widget timings and skips variants, filters, and sibling dashboards', async () => {
    const { meta } = await openMeta()
    const empty: QueryResult = { columns: [], rows: [] }
    for (const [ref, durationMs] of [
      ['orders/kpi_a', 14],
      ['orders/chart_b', 42],
      ['orders/chart_b#filtered', 99],
      ['orders/filter:region', 5],
      ['orders_extra/kpi_a', 77],
    ] as const) {
      meta.widgetCache.saveWidget({
        ref,
        key: 'k',
        result: empty,
        computedAt: '2026-12-07T00:00:00.000Z',
        durationMs,
      })
    }

    expect(Object.fromEntries(meta.widgetCache.dashboardWidgetDurations('orders'))).toEqual({
      kpi_a: 14,
      chart_b: 42,
    })
  })

  test('hot in-memory cache invalidates immediately on save, forget, prune, and clearAll', async () => {
    const { meta } = await openMeta()
    const v1: QueryResult = { columns: [{ name: 'n', type: 'INTEGER', kind: 'number' }], rows: [{ n: 1 }] }
    const v2: QueryResult = { columns: [{ name: 'n', type: 'INTEGER', kind: 'number' }], rows: [{ n: 2 }] }
    const startVer = meta.widgetCache.version

    meta.widgetCache.saveWidget({
      ref: 'd/w',
      key: 'k1',
      result: v1,
      computedAt: '2026-12-09T00:00:00Z',
      durationMs: 5,
    })
    expect(meta.widgetCache.version).toBeGreaterThan(startVer)
    expect(meta.widgetCache.cachedWidget('d/w', 'k1')?.result).toEqual(v1)

    meta.widgetCache.saveWidget({
      ref: 'd/w',
      key: 'k2',
      result: v2,
      computedAt: '2026-12-09T00:01:00Z',
      durationMs: 4,
    })
    expect(meta.widgetCache.cachedWidget('d/w', 'k1')).toBeUndefined()
    expect(meta.widgetCache.cachedWidget('d/w', 'k2')?.result).toEqual(v2)

    meta.widgetCache.forgetWidgets(['d/w'])
    expect(meta.widgetCache.cachedWidget('d/w', 'k2')).toBeUndefined()

    meta.widgetCache.saveWidget({
      ref: 'd/w#a',
      key: 'ka',
      result: v1,
      computedAt: '2026-12-09T00:02:00Z',
      durationMs: 3,
    })
    meta.widgetCache.pruneWidgets('d/w#', 0)
    expect(meta.widgetCache.cachedWidget('d/w#a', 'ka')).toBeUndefined()

    meta.widgetCache.saveWidget({
      ref: 'd/x',
      key: 'kx',
      result: v1,
      computedAt: '2026-12-09T00:03:00Z',
      durationMs: 2,
    })
    meta.widgetCache.clearAll()
    expect(meta.widgetCache.cachedWidget('d/x', 'kx')).toBeUndefined()
  })
})
