import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import type { SqlAstResult } from '../db/sql-ast.ts'
import {
  diagnosePartitionSafety,
  type PartitionFallbackReason,
  type PartitionSafetyDiagnosis,
} from './incremental-model.ts'
import {
  cleanup,
  duckdbOf,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const DEMO_MODELS = new Set(['deals', 'monthly_revenue'])

function stagedNames(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([name]) => String(name)).filter((name) => !DEMO_MODELS.has(name))
}

function itemsConnector(getRows: () => Record<string, unknown>[]) {
  return defineConnector({
    id: 'analytics',
    name: 'Analytics',
    version: '0.1.0',
    description: 'Test items',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'items',
          primaryKey: ['id'],
          syncMode: 'incremental' as const,
          cursorField: 'updated_at',
          columns: {
            id: 'BIGINT',
            parent_id: 'BIGINT',
            event_date: 'DATE',
            val: 'BIGINT',
            updated_at: 'TIMESTAMP',
          },
        },
      ]
    },
    async *read() {
      yield { type: 'records', records: getRows() }
    },
  })
}

function ordersConnector(getRows: () => Record<string, unknown>[]) {
  return defineConnector({
    id: 'orders_src',
    name: 'Orders',
    version: '0.1.0',
    description: 'Test orders',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'orders',
          primaryKey: ['id'],
          syncMode: 'incremental' as const,
          cursorField: 'updated_at',
          columns: {
            id: 'BIGINT',
            created_at: 'TIMESTAMP',
            amount: 'BIGINT',
            updated_at: 'TIMESTAMP',
          },
        },
      ]
    },
    async *read() {
      yield { type: 'records', records: getRows() }
    },
  })
}

describe('incremental model safety fallbacks', () => {
  test('falls back to a full rebuild for GROUP BY ROLLUP and keeps the NULL grand-total row up to date', async () => {
    let rows: Record<string, unknown>[] = [
      { id: 1, parent_id: null, event_date: '2026-01-01', val: 10, updated_at: '2026-01-01T00:00:00Z' },
      { id: 2, parent_id: null, event_date: '2026-01-02', val: 20, updated_at: '2026-01-02T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([itemsConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'rollup_totals',
        sql: 'select event_date, sum(val) as total from analytics.items group by rollup(event_date)',
      },
      { partitionBy: 'event_date' },
    )
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(
      (
        await engine.query(
          owner,
          'select event_date, total from models.rollup_totals order by event_date nulls last',
        )
      ).rows,
    ).toEqual([
      { event_date: '2026-01-01', total: 10 },
      { event_date: '2026-01-02', total: 20 },
      { event_date: null, total: 30 },
    ])

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    rows = [{ id: 2, parent_id: null, event_date: '2026-01-02', val: 50, updated_at: '2026-01-03T00:00:00Z' }]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect(stagedNames(fullSpy)).toEqual(['rollup_totals'])
    expect(
      (
        await engine.query(
          owner,
          'select event_date, total from models.rollup_totals order by event_date nulls last',
        )
      ).rows,
    ).toEqual([
      { event_date: '2026-01-01', total: 10 },
      { event_date: '2026-01-02', total: 50 },
      { event_date: null, total: 60 },
    ])
  })

  test('falls back to a full rebuild for direct and CTE self-joins so child partitions reflect parent updates', async () => {
    let rows: Record<string, unknown>[] = [
      { id: 1, parent_id: null, event_date: '2026-01-01', val: 10, updated_at: '2026-01-01T00:00:00Z' },
      { id: 2, parent_id: 1, event_date: '2026-01-02', val: 5, updated_at: '2026-01-02T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([itemsConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'direct_self_join',
        sql: 'select c.id, c.event_date, p.val as parent_val from analytics.items c join analytics.items p on c.parent_id = p.id',
      },
      { partitionBy: 'event_date' },
    )
    await workspaceOf(engine).saveModel(
      {
        name: 'cte_self_join',
        sql: `
          with base as (select id, parent_id, event_date, val from analytics.items)
          select c.id, c.event_date, p.val as parent_val
          from base c
          join base p on c.parent_id = p.id
        `,
      },
      { partitionBy: 'event_date' },
    )
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select * from models.direct_self_join')).rows).toEqual([
      { id: 2, event_date: '2026-01-02', parent_val: 10 },
    ])

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    rows = [{ id: 1, parent_id: null, event_date: '2026-01-01', val: 99, updated_at: '2026-01-03T00:00:00Z' }]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect(stagedNames(fullSpy).sort()).toEqual(['cte_self_join', 'direct_self_join'])
    expect((await engine.query(owner, 'select * from models.direct_self_join')).rows).toEqual([
      { id: 2, event_date: '2026-01-02', parent_val: 99 },
    ])
    expect((await engine.query(owner, 'select * from models.cte_self_join')).rows).toEqual([
      { id: 2, event_date: '2026-01-02', parent_val: 99 },
    ])
  })

  test('falls back to a full rebuild when a UNION ALL query defines a ROLLUP CTE on the union node', async () => {
    let rows: Record<string, unknown>[] = [
      { id: 1, parent_id: null, event_date: '2026-01-01', val: 10, updated_at: '2026-01-01T00:00:00Z' },
      { id: 2, parent_id: null, event_date: '2026-01-02', val: 20, updated_at: '2026-01-02T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([itemsConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'union_rollup_cte',
        sql: `
          with rolled as (
            select event_date, sum(val) as total
            from analytics.items
            group by rollup(event_date)
          )
          select event_date, total from rolled
          union all
          select date '2026-01-03' as event_date, 5 as total where false
        `,
      },
      { partitionBy: 'event_date' },
    )
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    rows = [{ id: 2, parent_id: null, event_date: '2026-01-02', val: 99, updated_at: '2026-01-03T00:00:00Z' }]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect(stagedNames(fullSpy)).toEqual(['union_rollup_cte'])
    expect(
      (
        await engine.query(
          owner,
          'select event_date, total from models.union_rollup_cte order by event_date nulls last',
        )
      ).rows,
    ).toEqual([
      { event_date: '2026-01-01', total: 10 },
      { event_date: '2026-01-02', total: 99 },
      { event_date: null, total: 109 },
    ])
  })

  test('plans incremental rebuilds for CAST(ts AS DATE) and local_time(ts)::date partitioned models', async () => {
    let rows: Record<string, unknown>[] = [
      { id: 1, created_at: '2026-01-01T15:00:00Z', amount: 10, updated_at: '2026-01-01T15:00:00Z' },
      { id: 2, created_at: '2026-01-02T03:00:00Z', amount: 20, updated_at: '2026-01-02T03:00:00Z' },
    ]
    const engine = await openTestEngine({
      ...inProcess([ordersConnector(() => rows)]),
      projectTimezone: 'America/New_York',
      blank: true,
    })
    await workspaceOf(engine).saveSource({
      id: 'orders_src',
      name: 'Orders',
      connector: 'orders_src',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'utc_daily_orders',
        sql: 'select cast(created_at as date) as day, sum(amount) as total from orders_src.orders group by 1',
      },
      { partitionBy: 'day' },
    )
    await workspaceOf(engine).saveModel(
      {
        name: 'local_daily_orders',
        sql: 'select local_time(created_at)::date as day, sum(amount) as total from orders_src.orders group by 1',
      },
      { partitionBy: 'day' },
    )
    expect((await engine.sync(owner, 'orders_src')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    rows = [{ id: 3, created_at: '2026-01-02T02:00:00Z', amount: 30, updated_at: '2026-01-03T00:00:00Z' }]
    expect((await engine.sync(owner, 'orders_src')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual([])
    expect(stagedNames(incSpy).sort()).toEqual(['local_daily_orders', 'utc_daily_orders'])

    expect(
      (await engine.query(owner, 'select day, total from models.utc_daily_orders order by day')).rows,
    ).toEqual([
      { day: '2026-01-01', total: 10 },
      { day: '2026-01-02', total: 50 },
    ])
    expect(
      (await engine.query(owner, 'select day, total from models.local_daily_orders order by day')).rows,
    ).toEqual([{ day: '2026-01-01', total: 60 }])
  })
})

describe('diagnosePartitionSafety', () => {
  const tableColumns = new Map<string, readonly string[]>([
    ['analytics.items', ['id', 'parent_id', 'event_date', 'category', 'val', 'created_at']],
    ['analytics.other', ['id', 'event_date', 'val', 'created_at']],
  ])

  async function openParser() {
    const db = await DuckDB.open(':memory:')
    onCleanup(() => db.close())
    return db
  }

  async function diagnose(
    db: DuckDB,
    sql: string,
    partitionBy: string,
    cols: ReadonlyMap<string, readonly string[]> = tableColumns,
  ): Promise<PartitionSafetyDiagnosis> {
    const parsed = await db.parseSqlAst(sql)
    return diagnosePartitionSafety({ parsed, partitionBy, tableColumns: cols })
  }

  function expectReasons(diagnosis: PartitionSafetyDiagnosis, expected: PartitionFallbackReason[]) {
    expect(diagnosis).toEqual({ safe: false, reasons: expected })
  }

  test('marks direct, CAST AS DATE, local_time::date, and UNION ALL models as safe', async () => {
    const db = await openParser()
    expect(
      await diagnose(
        db,
        'select event_date, sum(val) from analytics.items group by event_date',
        'event_date',
      ),
    ).toEqual({ safe: true, usesLocalTime: false })
    expect(
      await diagnose(
        db,
        'select cast(created_at as date) as day, sum(val) from analytics.items group by 1',
        'day',
      ),
    ).toEqual({ safe: true, usesLocalTime: false })
    expect(
      await diagnose(db, 'select created_at::date as day, sum(val) from analytics.items group by 1', 'day'),
    ).toEqual({ safe: true, usesLocalTime: false })
    expect(
      await diagnose(
        db,
        'select local_time(created_at)::date as day, sum(val) from analytics.items group by 1',
        'day',
      ),
    ).toEqual({ safe: true, usesLocalTime: true })
    expect(
      await diagnose(
        db,
        'select date(local_time(created_at)) as day, sum(val) from analytics.items group by 1',
        'day',
      ),
    ).toEqual({ safe: true, usesLocalTime: true })
    expect(
      await diagnose(
        db,
        'select event_date, val from analytics.items union all select local_time(created_at)::date as event_date, val from analytics.other',
        'event_date',
      ),
    ).toEqual({ safe: true, usesLocalTime: true })

    const legacyCastAst: SqlAstResult = {
      kind: 'parsed',
      statements: [
        {
          node: {
            type: 'SELECT_NODE',
            select_list: [
              {
                class: 'CAST',
                type: 'OPERATOR_CAST',
                alias: 'day',
                cast_type: { id: 'DATE' },
                child: { class: 'COLUMN_REF', type: 'COLUMN_REF', column_names: ['created_at'] },
              },
            ],
            from_table: { type: 'BASE_TABLE', schema_name: 'analytics', table_name: 'items' },
          },
        },
      ],
    }
    expect(diagnosePartitionSafety({ parsed: legacyCastAst, partitionBy: 'day', tableColumns })).toEqual({
      safe: true,
      usesLocalTime: false,
    })
  })

  test('reports each partition fallback reason accurately', async () => {
    const db = await openParser()

    expectReasons(
      diagnosePartitionSafety({
        parsed: { kind: 'error', errorType: 'parser', message: 'syntax error' },
        partitionBy: 'event_date',
        tableColumns,
      }),
      ['parse-error'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date from analytics.items; select event_date from analytics.other',
        'event_date',
      ),
      ['parse-error'],
    )

    expectReasons(
      await diagnose(
        db,
        'select event_date, sum(val) over (order by event_date) as running from analytics.items',
        'event_date',
      ),
      ['unsafe-node'],
    )
    expectReasons(await diagnose(db, 'select event_date, val from analytics.items limit 10', 'event_date'), [
      'unsafe-node',
    ])
    expectReasons(
      await diagnose(
        db,
        'select distinct on (event_date) event_date, val from analytics.items order by event_date, val desc',
        'event_date',
      ),
      ['unsafe-node'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date, sum(val) from analytics.items group by rollup(event_date)',
        'event_date',
      ),
      ['unsafe-node'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date, sum(val) from analytics.items group by grouping sets (())',
        'event_date',
      ),
      ['unsafe-node', 'missing-group-by'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date, val from analytics.items union all select event_date, val from analytics.other limit 10',
        'event_date',
      ),
      ['unsafe-node'],
    )

    expectReasons(
      await diagnose(
        db,
        "with m as (select date_trunc('month', event_date)::date as event_date, val from analytics.items) select event_date, sum(val) from m group by 1",
        'event_date',
      ),
      ['cte-transform'],
    )
    expectReasons(
      await diagnose(
        db,
        "select cast(shifted as date) as day, sum(val) from (select created_at + interval '14 days' as shifted, val from analytics.items) sub group by 1",
        'day',
      ),
      ['cte-transform'],
    )
    expectReasons(
      await diagnose(
        db,
        "with a as (select created_at + interval '14 days' as s1, val from analytics.items), b as (select s1 as s2, val from a) select cast(s2 as date) as day, sum(val) from b group by 1",
        'day',
      ),
      ['cte-transform'],
    )
    expectReasons(
      await diagnose(
        db,
        "select cast(local_time(shifted) as date) as day, sum(val) from (select created_at + interval '14 days' as shifted, val from analytics.items) sub group by 1",
        'day',
      ),
      ['cte-transform'],
    )

    expectReasons(await diagnose(db, 'select id, val from analytics.items', 'event_date'), ['missing-column'])

    expectReasons(
      await diagnose(
        db,
        "select date_trunc('month', event_date)::date as event_month, sum(val) from analytics.items group by 1",
        'event_month',
      ),
      ['non-date-preserving'],
    )
    expectReasons(
      await diagnose(
        db,
        'select cast(created_at as varchar) as day, sum(val) from analytics.items group by 1',
        'day',
      ),
      ['non-date-preserving'],
    )
    expectReasons(
      await diagnose(
        db,
        'select lower(event_date) as event_date, sum(val) from analytics.items group by 1',
        'event_date',
      ),
      ['non-date-preserving'],
    )
    expectReasons(
      await diagnose(
        db,
        "select local_time(created_at + interval '1 day')::date as day, sum(val) from analytics.items group by 1",
        'day',
      ),
      ['non-date-preserving'],
    )

    expectReasons(
      await diagnose(db, 'select event_date, sum(val) from analytics.items group by category', 'event_date'),
      ['missing-group-by'],
    )

    expectReasons(
      await diagnose(
        db,
        'select event_date, val from analytics.items union select event_date, val from analytics.other',
        'event_date',
      ),
      ['unsupported-set-op'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date, val from analytics.items except all select event_date, val from analytics.other',
        'event_date',
      ),
      ['unsupported-set-op'],
    )
    expectReasons(
      await diagnose(
        db,
        'select event_date, val from analytics.items intersect all select event_date, val from analytics.other',
        'event_date',
      ),
      ['unsupported-set-op'],
    )

    expectReasons(
      await diagnose(db, 'select event_date, * from analytics.unknown_tbl', 'event_date', new Map()),
      ['partial-lineage'],
    )

    expectReasons(
      await diagnose(
        db,
        'select c.id, c.event_date, p.val from analytics.items c join analytics.items p on c.parent_id = p.id',
        'event_date',
      ),
      ['self-join'],
    )
  })
})
