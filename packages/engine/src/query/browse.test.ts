import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { browseQuery, compileBrowse, subquery } from './browse.ts'
import type { Engine } from '../engine.ts'
import { tokenAuthenticator } from '../auth/principal.ts'
import { serve } from '../http/server.ts'
import { cleanup, demoEngine, duckdbOf, owner } from '../testing/harness.ts'

let engine: Engine

beforeAll(async () => {
  engine = await demoEngine()
})

afterAll(cleanup)

const count = async (sql: string) => (await engine.query(owner, sql, 1)).rows[0]!.n as number

describe('table pages', () => {
  test('returns one page of a source table with its columns and total', async () => {
    const total = await count('select count(*) as n from demo.deal')
    const page = await engine.tableRows(owner, 'demo.deal', { limit: 10, offset: 5 })
    expect(page.total).toBe(total)
    expect(page.rows).toHaveLength(10)
    expect(page.columns.find((c) => c.name === 'amount')).toMatchObject({ type: 'DOUBLE', kind: 'number' })
    expect(page.columns.find((c) => c.name === 'created_at')!.kind).toBe('timestamp')
    expect(page.sql).toBe('select *\nfrom "demo"."deal"\nlimit 10 offset 5')
    expect(page.baseSql).toBe('select *\nfrom "demo"."deal"')
  })

  test('reads models too', async () => {
    const page = await engine.tableRows(owner, 'models.deals', { limit: 3 })
    expect(page.rows).toHaveLength(3)
    expect(page.total).toBeGreaterThan(3)
  })

  test('refuses unknown tables, engine tables and oversized pages', async () => {
    await expect(engine.tableRows(owner, 'demo.nope')).rejects.toThrow('Unknown table')
    await expect(engine.tableRows(owner, '_sync.stream_state')).rejects.toThrow('Unknown table')
    await expect(engine.tableRows(owner, 'deal')).rejects.toThrow('Unknown table')
    await expect(engine.tableRows(owner, 'demo.deal', { limit: 100_000 })).rejects.toThrow('limit')
    await expect(engine.tableRows(owner, 'demo.deal', { offset: -1 })).rejects.toThrow('offset')
  })

  test('is served over HTTP', async () => {
    const server = serve(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { port: 0, authenticator: tokenAuthenticator('t', owner.subject) },
    )
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/tables/demo.owner/rows`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 2, sort: [{ column: 'name' }] }),
      })
      const body = (await response.json()) as { rows: unknown[]; sql: string }
      expect(response.status).toBe(200)
      expect(body.rows).toHaveLength(2)
      expect(body.sql).toContain('order by "name" asc')
    } finally {
      await server.stop(true)
    }
  })
})

describe('sorting and filters', () => {
  test('sorts and filters in SQL, and the reported SQL is what ran', async () => {
    const page = await engine.tableRows(owner, 'demo.deal', {
      sort: [{ column: 'amount', desc: true }],
      filters: [
        { column: 'stage', op: 'contains', value: 'WON' },
        { column: 'amount', op: 'gte', value: 1000 },
        { column: 'closed_at', op: 'after', value: '2000-01-01' },
      ],
      limit: 500,
    })
    expect(page.sql).toBe(
      [
        'select *',
        'from "demo"."deal"',
        `where contains(lower("stage"), lower('WON'))`,
        '  and "amount" >= 1000',
        `  and "closed_at" >= TIMESTAMP '2000-01-02 00:00:00'`,
        'order by "amount" desc',
        'limit 500',
      ].join('\n'),
    )
    expect(page.total).toBe(
      await count(`select count(*) as n from demo.deal where stage = 'closed_won' and amount >= 1000`),
    )
    const amounts = page.rows.map((row) => row.amount as number)
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a))
    expect(page.rows.every((row) => row.stage === 'closed_won')).toBe(true)
    expect((await engine.runSql(owner, page.baseSql, { limit: 500 })).total).toBe(page.total)
  })

  test('null, boolean, range and date filters', async () => {
    const open = await engine.tableRows(owner, 'demo.deal', {
      filters: [{ column: 'closed_at', op: 'is_null' }],
    })
    expect(open.total).toBe(await count('select count(*) as n from demo.deal where closed_at is null'))
    const won = await engine.tableRows(owner, 'demo.deal', {
      filters: [{ column: 'is_won', op: 'is_true' }],
    })
    expect(won.total).toBe(await count('select count(*) as n from demo.deal where is_won'))
    const range = await engine.tableRows(owner, 'demo.deal', {
      filters: [{ column: 'amount', op: 'between', value: '5000', to: 20000 }],
    })
    expect(range.total).toBe(
      await count('select count(*) as n from demo.deal where amount between 5000 and 20000'),
    )
    const days = await engine.tableRows(owner, 'demo.deal', {
      filters: [{ column: 'created_at', op: 'date_between', value: '2000-01-01', to: '2100-01-01' }],
    })
    expect(days.total).toBe(await count('select count(*) as n from demo.deal'))
  })

  test('values are escaped and identifiers are checked', async () => {
    const quoted = await engine.tableRows(owner, 'demo.deal', {
      filters: [{ column: 'name', op: 'equals', value: `x'; drop table demo.deal; --` }],
    })
    expect(quoted.total).toBe(0)
    expect(quoted.sql).toContain(`"name" = 'x''; drop table demo.deal; --'`)
    expect(await count('select count(*) as n from demo.deal')).toBeGreaterThan(0)

    await expect(
      engine.tableRows(owner, 'demo.deal', { sort: [{ column: 'amount" desc; --' }] }),
    ).rejects.toThrow('Unknown column')
    await expect(
      engine.tableRows(owner, 'demo.deal', { filters: [{ column: 'amount', op: 'gt', value: '1 or 1=1' }] }),
    ).rejects.toThrow('not a number')
    await expect(
      engine.tableRows(owner, 'demo.deal', {
        filters: [{ column: 'created_at', op: 'before', value: "2024-01-01' or '1" }],
      }),
    ).rejects.toThrow('not a date')
    await expect(
      engine.tableRows(owner, 'demo.deal', {
        filters: [{ column: 'created_at', op: 'on', value: '2023-02-29' }],
      }),
    ).rejects.toThrow('not a date')
    await expect(
      engine.tableRows(owner, 'demo.deal', { filters: [{ column: 'name', op: 'gt', value: 1 }] }),
    ).rejects.toThrow('not a number column')
    await expect(
      engine.tableRows(owner, 'demo.deal', { filters: [{ column: 'name', op: 'nope' as never, value: 1 }] }),
    ).rejects.toThrow('Unknown filter')
  })

  test('contains matches % and _ as themselves, with no LIKE wildcards to escape', async () => {
    const from = `(select * from (values ('50% off'), ('500 off'), ('a_b'), ('axb')) as t(label))`
    const matching = async (value: string) => {
      const { sql } = compileBrowse(from, [{ name: 'label', kind: 'string' }], {
        filters: [{ column: 'label', op: 'contains', value }],
      })
      return (await engine.query(owner, sql, 10)).rows.map((row) => row.label)
    }
    expect(await matching('0%')).toEqual(['50% off'])
    expect(await matching('a_b')).toEqual(['a_b'])
  })

  test('quotes odd column names', () => {
    const query = compileBrowse('t', [{ name: 'we"ird', kind: 'string' }], {
      filters: [{ column: 'we"ird', op: 'not_null' }],
      sort: [{ column: 'we"ird' }],
    })
    expect(query.sql).toBe('select *\nfrom t\nwhere "we""ird" is not null\norder by "we""ird" asc\nlimit 50')
  })

  test('emits half-open TIMESTAMP ranges for timestamp columns and DATE comparisons for date columns', () => {
    const cols = [
      { name: 'ts', kind: 'timestamp' as const },
      { name: 'day', kind: 'date' as const },
    ]
    const whereOf = (filters: Parameters<typeof compileBrowse>[2]['filters']) =>
      compileBrowse('t', cols, { filters }).baseSql

    expect(whereOf([{ column: 'ts', op: 'on', value: '2024-02-29' }])).toBe(
      `select *\nfrom t\nwhere "ts" >= TIMESTAMP '2024-02-29 00:00:00' and "ts" < TIMESTAMP '2024-03-01 00:00:00'`,
    )
    expect(whereOf([{ column: 'ts', op: 'before', value: '2024-05-01' }])).toBe(
      `select *\nfrom t\nwhere "ts" < TIMESTAMP '2024-05-01 00:00:00'`,
    )
    expect(whereOf([{ column: 'ts', op: 'after', value: '2024-12-31' }])).toBe(
      `select *\nfrom t\nwhere "ts" >= TIMESTAMP '2025-01-01 00:00:00'`,
    )
    expect(whereOf([{ column: 'ts', op: 'date_between', value: '2024-02-28', to: '2024-02-29' }])).toBe(
      `select *\nfrom t\nwhere "ts" >= TIMESTAMP '2024-02-28 00:00:00' and "ts" < TIMESTAMP '2024-03-01 00:00:00'`,
    )

    expect(whereOf([{ column: 'day', op: 'on', value: '2024-02-29' }])).toBe(
      `select *\nfrom t\nwhere "day" = DATE '2024-02-29'`,
    )
    expect(whereOf([{ column: 'day', op: 'before', value: '2024-05-01' }])).toBe(
      `select *\nfrom t\nwhere "day" < DATE '2024-05-01'`,
    )
    expect(whereOf([{ column: 'day', op: 'after', value: '2024-12-31' }])).toBe(
      `select *\nfrom t\nwhere "day" > DATE '2024-12-31'`,
    )
    expect(whereOf([{ column: 'day', op: 'date_between', value: '2024-02-28', to: '2024-02-29' }])).toBe(
      `select *\nfrom t\nwhere "day" between DATE '2024-02-28' and DATE '2024-02-29'`,
    )
  })

  test('timestamp range filters match calendar-day boundaries across midnight, leap day, month end, and year end', async () => {
    const source = `
      select * from (values
        (1, 'feb28-end',   TIMESTAMP '2024-02-28 23:59:59.999999', TIMESTAMPTZ '2024-02-28 23:59:59.999999+00', DATE '2024-02-28'),
        (2, 'leap-start',  TIMESTAMP '2024-02-29 00:00:00.000000', TIMESTAMPTZ '2024-02-29 00:00:00.000000+00', DATE '2024-02-29'),
        (3, 'leap-end',    TIMESTAMP '2024-02-29 23:59:59.999999', TIMESTAMPTZ '2024-02-29 23:59:59.999999+00', DATE '2024-02-29'),
        (4, 'mar01-start', TIMESTAMP '2024-03-01 00:00:00.000000', TIMESTAMPTZ '2024-03-01 00:00:00.000000+00', DATE '2024-03-01'),
        (5, 'apr30-start', TIMESTAMP '2024-04-30 00:00:00.000000', TIMESTAMPTZ '2024-04-30 00:00:00.000000+00', DATE '2024-04-30'),
        (6, 'apr30-end',   TIMESTAMP '2024-04-30 23:59:59.999999', TIMESTAMPTZ '2024-04-30 23:59:59.999999+00', DATE '2024-04-30'),
        (7, 'may01-start', TIMESTAMP '2024-05-01 00:00:00.000000', TIMESTAMPTZ '2024-05-01 00:00:00.000000+00', DATE '2024-05-01'),
        (8, 'dec31-start', TIMESTAMP '2024-12-31 00:00:00.000000', TIMESTAMPTZ '2024-12-31 00:00:00.000000+00', DATE '2024-12-31'),
        (9, 'dec31-end',   TIMESTAMP '2024-12-31 23:59:59.999999', TIMESTAMPTZ '2024-12-31 23:59:59.999999+00', DATE '2024-12-31'),
        (10, 'jan01-start', TIMESTAMP '2025-01-01 00:00:00.000000', TIMESTAMPTZ '2025-01-01 00:00:00.000000+00', DATE '2025-01-01'),
        (11, 'null-row',   cast(null as timestamp),                cast(null as timestamptz),                   cast(null as date))
      ) as t(ord, label, ts, tstz, day)
    `
    const cases: {
      op: 'on' | 'before' | 'after' | 'date_between'
      value: string
      to?: string
      expected: string[]
    }[] = [
      { op: 'on', value: '2024-02-29', expected: ['leap-start', 'leap-end'] },
      { op: 'on', value: '2024-04-30', expected: ['apr30-start', 'apr30-end'] },
      { op: 'on', value: '2024-12-31', expected: ['dec31-start', 'dec31-end'] },
      { op: 'before', value: '2024-02-29', expected: ['feb28-end'] },
      {
        op: 'before',
        value: '2024-05-01',
        expected: ['feb28-end', 'leap-start', 'leap-end', 'mar01-start', 'apr30-start', 'apr30-end'],
      },
      {
        op: 'after',
        value: '2024-02-29',
        expected: [
          'mar01-start',
          'apr30-start',
          'apr30-end',
          'may01-start',
          'dec31-start',
          'dec31-end',
          'jan01-start',
        ],
      },
      { op: 'after', value: '2024-12-31', expected: ['jan01-start'] },
      {
        op: 'date_between',
        value: '2024-02-29',
        to: '2024-04-30',
        expected: ['leap-start', 'leap-end', 'mar01-start', 'apr30-start', 'apr30-end'],
      },
      { op: 'date_between', value: '2024-12-31', to: '2024-12-31', expected: ['dec31-start', 'dec31-end'] },
      { op: 'date_between', value: '2025-01-01', to: '2024-12-31', expected: [] },
    ]

    for (const column of ['ts', 'tstz', 'day'] as const) {
      for (const { op, value, to, expected } of cases) {
        const result = await engine.runSql(owner, source, {
          sort: [{ column: 'ord' }],
          filters: [{ column, op, value, ...(to ? { to } : {}) }],
        })
        expect(result.rows.map((row) => row.label)).toEqual(expected)
        expect(result.total).toBe(expected.length)
        const rerun = await engine.runSql(owner, result.baseSql)
        expect(rerun.total).toBe(expected.length)
      }
    }
  })
})

describe('SQL editor', () => {
  test('pages and sorts a user query', async () => {
    const sql = 'select owner_id, count(*) as deals from demo.deal group by 1 order by 2 desc; -- top owners'
    const result = await engine.runSql(owner, sql, { limit: 2, sort: [{ column: 'deals' }] })
    expect(result.total).toBe(await count('select count(distinct owner_id) as n from demo.deal'))
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0]!.deals as number).toBeLessThanOrEqual(result.rows[1]!.deals as number)
    expect(subquery('select 1;\n')).toBe('(\nselect 1\n) as q')
    expect(subquery(`select ';' as "a;b"; /* done */`)).toBe(`(\nselect ';' as "a;b"  /* done */\n) as q`)
    expect(subquery("select 'it''s; fine';")).toBe("(\nselect 'it''s; fine'\n) as q")
  })

  test('only runs a single SELECT', async () => {
    await expect(engine.runSql(owner, 'delete from demo.deal')).rejects.toThrow('Only SELECT')
    await expect(engine.runSql(owner, 'select 1; drop table demo.deal')).rejects.toThrow('Only SELECT')
    await expect(engine.runSql(owner, 'select 1; select 2')).rejects.toThrow('exactly one SELECT')
    await expect(engine.runSql(owner, '   ')).rejects.toThrow()
    expect(await count('select count(*) as n from demo.deal')).toBeGreaterThan(0)
  })
})

describe('schema for editor completion', () => {
  test('lists tables and models with their columns, without engine internals', async () => {
    const schema = await engine.schema(owner)
    expect(schema['demo.deal']).toContain('amount')
    expect(schema['models.deals']).toBeDefined()
    expect(
      (
        await duckdbOf(engine).select(
          `select count(*) as n from information_schema.columns where table_name = 'deal' and column_name = '_sync_errors'`,
          1,
        )
      ).rows[0]!.n,
    ).toBeGreaterThan(0)
    for (const [table, columns] of Object.entries(schema)) {
      expect(table).not.toMatch(/^(_sync|information_schema|pg_catalog)/)
      expect(columns).not.toContain('_sync_errors')
      expect(columns).not.toContain('_synced_at')
    }
  })

  test('is served over HTTP', async () => {
    const server = serve(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { port: 0, authenticator: tokenAuthenticator('t', owner.subject) },
    )
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/schema`, {
        headers: { authorization: 'Bearer t' },
      })
      expect(response.status).toBe(200)
      expect(((await response.json()) as Record<string, string[]>)['demo.owner']).toContain('name')
    } finally {
      await server.stop(true)
    }
  })
})

describe('parameterized browse', () => {
  test('binds string, number, and boolean params while paging, sorting, filtering, truncating, and inlining display SQL', async () => {
    const db = duckdbOf(engine)
    const longNote = 'x'.repeat(2_500)
    const sql = `
      select id, region, amount, active, note
      from (values
        (1, 'EMEA', 100, true, '${longNote}'),
        (2, 'EMEA', 300, true, 'literal $p1 stays'),
        (3, 'EMEA', 50, false, 'inactive'),
        (4, 'US', 500, true, 'other region')
      ) as t(id, region, amount, active, note)
      where region = $p1 and amount >= $p2 and active = $p3
    `
    const result = await browseQuery(
      db,
      { sql, params: { p1: 'EMEA', p2: 100, p3: true } },
      {
        sort: [{ column: 'amount', desc: true }],
        filters: [{ column: 'note', op: 'not_contains', value: '$p2' }],
        limit: 1,
        offset: 1,
      },
    )
    expect(result.total).toBe(2)
    expect(result.limit).toBe(1)
    expect(result.offset).toBe(1)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]!.id).toBe(1)
    expect((result.rows[0]!.note as string).length).toBeLessThanOrEqual(2_001)
    expect(result.columns.map((c) => c.name)).toEqual(['id', 'region', 'amount', 'active', 'note'])
    expect(result.sql).toContain("where region = 'EMEA' and amount >= 100 and active = true")
    expect(result.sql).toContain("'literal $p1 stays'")
    expect(result.sql).toContain("lower('$p2')")
    expect(result.baseSql).not.toContain('limit 1')
    expect((await engine.runSql(owner, result.baseSql, { limit: 50 })).total).toBe(2)
  })

  test('runSql returns exact totals and display limit across empty, exact-fit, under-limit, over-limit, and offset pages', async () => {
    const empty = await engine.runSql(owner, 'select 1 as n where false', { limit: 10 })
    expect(empty.rows).toEqual([])
    expect(empty.total).toBe(0)
    expect(empty.columns.map((c) => c.name)).toEqual(['n'])
    expect(empty.sql).toContain('limit 10')

    const sql = 'select i as n from range(5) t(i) order by 1'
    const under = await engine.runSql(owner, sql, { limit: 10 })
    expect(under.rows.map((r) => r.n)).toEqual([0, 1, 2, 3, 4])
    expect(under.total).toBe(5)
    expect(under.sql).toContain('limit 10')

    const exact = await engine.runSql(owner, sql, { limit: 5 })
    expect(exact.rows.map((r) => r.n)).toEqual([0, 1, 2, 3, 4])
    expect(exact.total).toBe(5)
    expect(exact.sql).toContain('limit 5')

    const over = await engine.runSql(owner, sql, { limit: 3 })
    expect(over.rows.map((r) => r.n)).toEqual([0, 1, 2])
    expect(over.total).toBe(5)
    expect(over.sql).toContain('limit 3')

    const paged = await engine.runSql(owner, sql, { limit: 3, offset: 3 })
    expect(paged.rows.map((r) => r.n)).toEqual([3, 4])
    expect(paged.total).toBe(5)
    expect(paged.sql).toContain('limit 3 offset 3')
  })
})
