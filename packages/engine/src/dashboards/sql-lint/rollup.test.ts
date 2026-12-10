import { afterEach, describe, expect, test } from 'bun:test'
import type { SqlAstStatement } from '../../db/sql-ast.ts'
import type { WarehouseTable } from '../../db/warehouse.ts'
import { buildWorkspaceGraph, type WorkspaceDefinitions } from '../../lineage/lineage-graph.ts'
import type { DashboardDef, ModelDef } from '../../shared/types.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine } from '../../testing/harness.ts'
import { buildCatalogIndex, type CatalogEntry, type ColumnSemanticType } from './ast.ts'
import { checkClusteringFilterMismatch, checkSharedStagingCandidate } from './model-graph-rules.ts'
import {
  checkLowCompressionRollup,
  checkNonAdditiveRollupReagg,
  checkRollupCandidate,
  checkUseExistingRollup,
} from './rollup-rules.ts'
import type { SqlLintWarning } from './rules.ts'

afterEach(cleanup)

const engine = onceForAllTests(() => openTestEngine({ blank: true }))
const codes = (warnings: readonly SqlLintWarning[]) => warnings.map((w) => w.code)
const parseAst = async (sql: string) => duckdbOf(await engine()).parseSqlAst(sql)

async function stmts(sql: string): Promise<SqlAstStatement[]> {
  const parsed = await parseAst(sql)
  if (parsed.kind !== 'parsed') throw new Error(`Parse failed: ${parsed.message}`)
  return parsed.statements
}

async function astMap(entries: readonly (readonly [string, string])[]) {
  const map = new Map<string, SqlAstStatement[]>()
  for (const [k, sql] of entries) map.set(k, await stmts(sql))
  return map
}

function toTables(entries: readonly CatalogEntry[]): WarehouseTable[] {
  return entries.map((entry) => {
    const [schema = 'raw', table = entry.table] = entry.table.split('.')
    return {
      schema,
      table,
      rows: entry.rows ?? 0,
      columns: entry.columns.map((spec) => {
        const [name = spec, t = 'VARCHAR'] = spec.split(' ')
        const u = t.toUpperCase()
        const kind = u.startsWith('TIMESTAMP')
          ? 'timestamp'
          : u === 'DATE'
            ? 'date'
            : u.includes('INT') || u.includes('DOUBLE')
              ? 'number'
              : 'string'
        return { name, type: u, kind }
      }),
    }
  })
}

async function makeGraph(entries: readonly CatalogEntry[], defs: WorkspaceDefinitions) {
  return buildWorkspaceGraph(duckdbOf(await engine()), toTables(entries), defs)
}

function dash(id: string, sqls: readonly string[]): DashboardDef {
  return {
    id,
    title: id,
    filters: [],
    blocks: sqls.map((sql, i) => ({ id: `w${i + 1}`, title: `w${i + 1}`, type: 'table', sql })),
  }
}

const colSpecs = (s: string) => s.split(', ')
const RAW: CatalogEntry[] = [
  {
    table: 'raw.orders',
    rows: 200_000,
    columns: colSpecs(
      'id INTEGER, user_id INTEGER, region VARCHAR, status VARCHAR, channel VARCHAR, amount DOUBLE, created_at TIMESTAMP, updated_at TIMESTAMP, payload JSON',
    ),
  },
  { table: 'raw.customers', rows: 50_000, columns: colSpecs('id INTEGER, country VARCHAR, tier VARCHAR') },
  { table: 'raw.discounts', rows: 10_000, columns: colSpecs('id INTEGER, code VARCHAR') },
  {
    table: 'raw.small',
    rows: 500,
    columns: colSpecs('id INTEGER, created_at TIMESTAMP, amount DOUBLE, payload JSON'),
  },
]

describe('cross-model & rollup rules', () => {
  test('use-existing-rollup', async () => {
    const daily =
      "select date_trunc('day', created_at) as day, region, sum(amount) as rev, count(*) as n from raw.orders group by 1, 2"
    const monthly =
      "select date_trunc('month', created_at) as m, region, sum(amount) as rev from raw.orders group by 1, 2"
    const entries: CatalogEntry[] = [
      ...RAW,
      {
        table: 'models.daily_orders',
        rows: 1_200,
        columns: colSpecs('day TIMESTAMP, region VARCHAR, rev DOUBLE, n BIGINT'),
      },
      {
        table: 'models.monthly_orders',
        rows: 120,
        columns: colSpecs('m TIMESTAMP, region VARCHAR, rev DOUBLE'),
      },
    ]
    const catalog = buildCatalogIndex(entries)
    const graph = await makeGraph(entries, {
      models: [
        { name: 'daily_orders', sql: daily },
        { name: 'monthly_orders', sql: monthly },
      ],
      dashboards: [],
    })
    const modelAsts = await astMap([
      ['daily_orders', daily],
      ['monthly_orders', monthly],
    ])

    const run = async (sql: string, opts?: { excludeModel?: string; g?: typeof graph }) =>
      checkUseExistingRollup({
        statements: await stmts(sql),
        catalog,
        graph: opts?.g ?? graph,
        modelAsts,
        where: 'w',
        excludeModel: opts?.excludeModel,
      })

    const hit = await run(
      "select date_trunc('month', created_at) as m, region, sum(amount) as r, count(*) as c from raw.orders group by 1, 2",
    )
    expect(codes(hit)).toEqual(['use-existing-rollup'])
    expect(hit[0]?.message).toContain('models.daily_orders')
    expect(await run('select region, count(distinct user_id) as u from raw.orders group by 1')).toEqual([])
    expect(await run(daily, { excludeModel: 'daily_orders' })).toEqual([])
    const monthlyGraph = await makeGraph(entries, {
      models: [{ name: 'monthly_orders', sql: monthly }],
      dashboards: [],
    })
    expect(
      await run(
        "select date_trunc('day', created_at) as d, region, sum(amount) as r from raw.orders group by 1, 2",
        { g: monthlyGraph },
      ),
    ).toEqual([])
    expect(
      await run(
        "select date_trunc('day', created_at) as d, channel, sum(amount) as r, count(*) as c from raw.orders group by all",
      ),
    ).toEqual([])
    expect(
      codes(
        await run(
          "select date_trunc('month', created_at) as m, region, sum(amount) as r, count(*) as c from raw.orders group by all",
        ),
      ),
    ).toEqual(['use-existing-rollup'])

    const nullableCountRollup =
      "select date_trunc('day', created_at) as day, region, count(amount) as n from raw.orders group by 1, 2"
    const nullLiteralRollup =
      "select date_trunc('day', created_at) as day, region, count(null) as n from raw.orders group by 1, 2"
    const nullableEntries: CatalogEntry[] = [
      ...RAW,
      {
        table: 'models.daily_non_null_count',
        rows: 1_200,
        columns: colSpecs('day TIMESTAMP, region VARCHAR, n BIGINT'),
      },
      {
        table: 'models.daily_null_count',
        rows: 1_200,
        columns: colSpecs('day TIMESTAMP, region VARCHAR, n BIGINT'),
      },
    ]
    const nullableGraph = await makeGraph(nullableEntries, {
      models: [
        { name: 'daily_non_null_count', sql: nullableCountRollup },
        { name: 'daily_null_count', sql: nullLiteralRollup },
      ],
      dashboards: [],
    })
    const nullableAsts = await astMap([
      ['daily_non_null_count', nullableCountRollup],
      ['daily_null_count', nullLiteralRollup],
    ])
    expect(
      checkUseExistingRollup({
        statements: await stmts(
          "select date_trunc('month', created_at) as m, region, count(*) as c from raw.orders group by 1, 2",
        ),
        catalog: buildCatalogIndex(nullableEntries),
        graph: nullableGraph,
        modelAsts: nullableAsts,
        where: 'w',
      }),
    ).toEqual([])
  })

  test('use-existing-rollup matches soft-deleted base table when both filter _deleted', async () => {
    const filtered =
      "select date_trunc('day', created_at) as day, region, sum(amount) as rev from raw.sales where not _deleted group by 1, 2"
    const unfiltered =
      "select date_trunc('day', created_at) as day, region, sum(amount) as rev from raw.sales group by 1, 2"
    const entries: CatalogEntry[] = [
      {
        table: 'raw.sales',
        rows: 200_000,
        columns: colSpecs(
          'id INTEGER, region VARCHAR, amount DOUBLE, created_at TIMESTAMP, _deleted BOOLEAN',
        ),
      },
      {
        table: 'models.daily_sales',
        rows: 1_000,
        columns: colSpecs('day TIMESTAMP, region VARCHAR, rev DOUBLE'),
      },
      {
        table: 'models.daily_sales_raw',
        rows: 1_000,
        columns: colSpecs('day TIMESTAMP, region VARCHAR, rev DOUBLE'),
      },
    ]
    const catalog = buildCatalogIndex(entries)
    const modelAsts = await astMap([
      ['daily_sales', filtered],
      ['daily_sales_raw', unfiltered],
    ])
    const filteredGraph = await makeGraph(entries, {
      models: [{ name: 'daily_sales', sql: filtered }],
      dashboards: [],
    })
    const unfilteredGraph = await makeGraph(entries, {
      models: [{ name: 'daily_sales_raw', sql: unfiltered }],
      dashboards: [],
    })
    const q =
      "select date_trunc('month', created_at) as m, region, sum(amount) as r from raw.sales where not _deleted group by 1, 2"
    const hit = checkUseExistingRollup({
      statements: await stmts(q),
      catalog,
      graph: filteredGraph,
      modelAsts,
      where: 'w',
    })
    expect(codes(hit)).toEqual(['use-existing-rollup'])
    expect(hit[0]?.message).toContain('models.daily_sales')
    expect(
      checkUseExistingRollup({
        statements: await stmts(q),
        catalog,
        graph: unfilteredGraph,
        modelAsts,
        where: 'w',
      }),
    ).toEqual([])
    expect(
      checkUseExistingRollup({
        statements: await stmts('select _deleted, region, sum(amount) as r from raw.sales group by 1, 2'),
        catalog,
        graph: filteredGraph,
        modelAsts,
        where: 'w',
      }),
    ).toEqual([])
  })

  test('rollup-candidate', async () => {
    const catalog = buildCatalogIndex(RAW)
    const goodSqls = [
      "select date_trunc('day', created_at) as d, region, sum(amount) as rev from raw.orders where status = 'paid' group by 1, 2",
      "select date_trunc('week', created_at) as wk, channel, count(*) as n from raw.orders where status = 'paid' group by 1, 2",
      "select region, sum(amount) as rev from raw.orders where created_at >= timestamp '2025-01-01' group by 1",
    ]
    const goodGraph = await makeGraph(RAW, { models: [], dashboards: [dash('d1', goodSqls)] })
    const goodAsts = await astMap(goodSqls.map((sql, i) => [`widget:d1:w${i + 1}`, sql] as const))

    const hit = checkRollupCandidate({
      graph: goodGraph,
      catalog,
      subjectTable: 'raw.orders',
      readerAsts: goodAsts,
      where: 'ws',
    })
    expect(codes(hit)).toEqual(['rollup-candidate'])
    expect(hit[0]?.fix).toContain('local_time(created_at)::DATE')
    expect(hit[0]?.fix).toContain('partitionBy: "day"')
    expect(hit[0]?.fix).toContain('region')
    expect(hit[0]?.fix).not.toContain('amount')

    const sameNameMeasureSqls = [
      "select date_trunc('day', created_at) as d, region, sum(amount) as amount from raw.orders where status = 'paid' group by 1, 2",
      "select date_trunc('week', created_at) as wk, channel, sum(amount) as amount from raw.orders where status = 'paid' group by 1, 2",
      "select region, sum(amount) as amount from raw.orders where created_at >= timestamp '2025-01-01' group by 1",
    ]
    const measureGraph = await makeGraph(RAW, {
      models: [],
      dashboards: [dash('d_meas', sameNameMeasureSqls)],
    })
    const lineageHit = checkRollupCandidate({
      graph: measureGraph,
      catalog,
      subjectTable: 'raw.orders',
      where: 'ws',
    })
    expect(codes(lineageHit)).toEqual(['rollup-candidate'])
    expect(lineageHit[0]?.message).not.toContain('amount')
    expect(lineageHit[0]?.fix).not.toContain('amount')

    expect(
      checkRollupCandidate({
        graph: goodGraph,
        catalog,
        subjectTable: 'raw.orders',
        readerAsts: goodAsts,
        widgetDurationsMs: new Map([
          ['d1:w1', 15],
          ['d1:w2', 25],
          ['d1:w3', 30],
        ]),
        where: 'ws',
      }),
    ).toEqual([])
    expect(
      codes(
        checkRollupCandidate({
          graph: goodGraph,
          catalog,
          subjectTable: 'raw.orders',
          readerAsts: goodAsts,
          widgetDurationsMs: new Map([
            ['d1:w1', 250],
            ['d1:w2', 25],
            ['d1:w3', 30],
          ]),
          where: 'ws',
        }),
      ),
    ).toEqual(['rollup-candidate'])

    const badSqls = [
      'select id, user_id, region, amount, created_at from raw.orders limit 50',
      'select region, count(distinct user_id) as u from raw.orders group by 1',
      'select region, median(amount) as med from raw.orders group by 1',
    ]
    const badGraph = await makeGraph(RAW, { models: [], dashboards: [dash('d2', badSqls)] })
    const badAsts = await astMap(badSqls.map((sql, i) => [`widget:d2:w${i + 1}`, sql] as const))
    expect(
      checkRollupCandidate({
        graph: badGraph,
        catalog,
        subjectTable: 'raw.orders',
        readerAsts: badAsts,
        where: 'ws',
      }),
    ).toEqual([])
  })

  test('non-additive-rollup-reagg', async () => {
    const rollupSql =
      'select created_at::date as day, avg(amount) as avg_amount, count(distinct user_id) as distinct_users, median(amount) as median_price, sum(amount) as revenue, count(*) as orders from raw.orders group by 1'
    const entries: CatalogEntry[] = [
      ...RAW,
      {
        table: 'models.daily_rollup',
        rows: 365,
        columns: colSpecs(
          'day DATE, avg_amount DOUBLE, distinct_users BIGINT, median_price DOUBLE, revenue DOUBLE, orders BIGINT',
        ),
      },
    ]
    const catalog = buildCatalogIndex(entries)
    const graph = await makeGraph(entries, {
      models: [{ name: 'daily_rollup', sql: rollupSql }],
      dashboards: [],
    })
    const modelAsts = await astMap([['daily_rollup', rollupSql]])
    const run = async (sql: string) =>
      checkNonAdditiveRollupReagg({ statements: await stmts(sql), catalog, graph, modelAsts, where: 'w' })

    expect(codes(await run('select avg(avg_amount) as a from models.daily_rollup'))).toEqual([
      'non-additive-rollup-reagg',
    ])
    expect(codes(await run('select sum(distinct_users) as u from models.daily_rollup'))).toEqual([
      'non-additive-rollup-reagg',
    ])
    expect(codes(await run('select avg(median_price) as m from models.daily_rollup'))).toEqual([
      'non-additive-rollup-reagg',
    ])
    expect(await run('select sum(revenue) / sum(orders) as true_avg from models.daily_rollup')).toEqual([])
    expect(await run('select day, avg_amount from models.daily_rollup order by day')).toEqual([])
  })

  test('clustering-filter-mismatch', async () => {
    const entries: CatalogEntry[] = [
      ...RAW,
      {
        table: 'models.ev',
        rows: 250_000,
        columns: colSpecs('id INTEGER, created_at TIMESTAMP, updated_at TIMESTAMP, amount DOUBLE'),
      },
    ]
    const outCols = new Map<string, ColumnSemanticType>([
      ['id', 'OTHER'],
      ['created_at', 'TIMESTAMP'],
      ['updated_at', 'TIMESTAMP'],
      ['amount', 'OTHER'],
    ])
    const models: ModelDef[] = [
      { name: 'ev', sql: 'select id, created_at, updated_at, amount from raw.orders' },
    ]
    const mismatch = await makeGraph(entries, {
      models,
      dashboards: [
        dash('d1', [
          "select count(*) from models.ev where updated_at >= timestamp '2025-01-01'",
          "select sum(amount) from models.ev where updated_at >= timestamp '2025-02-01'",
          "select sum(amount) from models.ev where updated_at < timestamp '2025-03-01'",
        ]),
      ],
    })
    const aligned = await makeGraph(entries, {
      models,
      dashboards: [
        dash('d1', [
          "select count(*) from models.ev where created_at >= timestamp '2025-01-01'",
          "select sum(amount) from models.ev where updated_at >= timestamp '2025-02-01'",
        ]),
      ],
    })
    const run = (graph: typeof mismatch, builtRows = 250_000) =>
      checkClusteringFilterMismatch({
        modelName: 'ev',
        builtRows,
        outputColumns: outCols,
        clusteredColumn: 'created_at',
        graph,
        where: 'm',
      })

    const hit = run(mismatch)
    expect(codes(hit)).toEqual(['clustering-filter-mismatch'])
    expect(hit[0]?.fix).toContain('ORDER BY updated_at')
    expect(run(mismatch, 50_000)).toEqual([])
    expect(run(aligned)).toEqual([])
  })

  test('low-compression-rollup', async () => {
    const catalog = buildCatalogIndex(RAW)
    const grouped = await stmts('select created_at, user_id, sum(amount) as s from raw.orders group by 1, 2')
    const flat = await stmts('select id, amount from raw.orders')

    expect(
      codes(checkLowCompressionRollup({ statements: grouped, catalog, builtRows: 140_000, where: 'm' })),
    ).toEqual(['low-compression-rollup'])
    expect(checkLowCompressionRollup({ statements: grouped, catalog, builtRows: 5_000, where: 'm' })).toEqual(
      [],
    )
    expect(checkLowCompressionRollup({ statements: flat, catalog, builtRows: 200_000, where: 'm' })).toEqual(
      [],
    )
  })

  test('shared-staging-candidate', async () => {
    const catalog = buildCatalogIndex(RAW)
    const agg = (n: number) =>
      [`a${n}`, 'select region, sum(amount) as s from raw.orders group by 1'] as const
    const join1 = (n: number) =>
      [
        `j${n}`,
        'select o.region, c.country, sum(o.amount) as s from raw.orders o join raw.customers c on o.user_id = c.id group by 1, 2',
      ] as const
    const win = (n: number) =>
      [
        `w${n}`,
        'select id, amount, row_number() over (partition by user_id order by created_at desc) as rn from raw.orders',
      ] as const
    const multiJoin = (n: number) =>
      [
        `mj${n}`,
        'select o.id, c.country, d.code from raw.orders o join raw.customers c on o.user_id = c.id join raw.discounts d on o.id = d.id',
      ] as const

    async function check(pairs: readonly (readonly [string, string])[]) {
      const graph = await makeGraph(RAW, {
        models: pairs.map(([name, sql]) => ({ name, sql })),
        dashboards: [],
      })
      const first = pairs[0]?.[0] ?? ''
      return checkSharedStagingCandidate({
        modelName: first,
        graph,
        modelAsts: await astMap(pairs),
        catalog,
        where: `models.${first}`,
      })
    }

    expect(await check([agg(1), agg(2), agg(3), agg(4)])).toEqual([])
    expect(await check([join1(1), join1(2), join1(3)])).toEqual([])
    expect(codes(await check([join1(1), join1(2), join1(3), join1(4)]))).toEqual(['shared-staging-candidate'])
    expect(codes(await check([win(1), win(2), win(3)]))).toEqual(['shared-staging-candidate'])
    expect(codes(await check([multiJoin(1), multiJoin(2), multiJoin(3)]))).toEqual([
      'shared-staging-candidate',
    ])
  })
})
