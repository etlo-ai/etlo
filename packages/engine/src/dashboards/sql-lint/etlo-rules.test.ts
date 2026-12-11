import { afterEach, describe, expect, test } from 'bun:test'
import type { SqlAstStatement } from '../../db/sql-ast.ts'
import type { WarehouseTable } from '../../db/warehouse.ts'
import { buildWorkspaceGraph, type WorkspaceDefinitions } from '../../lineage/lineage-graph.ts'
import { diagnosePartitionSafety } from '../../models/incremental-model.ts'
import type { DashboardDef, ModelDef } from '../../shared/types.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine } from '../../testing/harness.ts'
import { buildCatalogIndex, type CatalogEntry, type ColumnSemanticType } from './ast.ts'
import {
  checkDashboardDuplicateScan,
  checkMissingPartitionBy,
  checkPartitionByFallback,
  checkUnboundedKpiPeriod,
  checkUnusedWideColumns,
  checkWidgetHotJson,
} from './etlo-rules.ts'
import type { SqlLintWarning } from './rules.ts'
import { checkWidgetExplore } from './explore-rules.ts'
import {
  checkExcessiveTextBlocks,
  checkGrainAutoDefault,
  checkIgnoresFiltersDefaults,
  checkSelectBlankDefault,
} from './widget-rules.ts'

afterEach(cleanup)

const engine = onceForAllTests(() => openTestEngine({ blank: true }))
const codes = (warnings: readonly SqlLintWarning[]) => warnings.map((w) => w.code)
const parseAst = async (sql: string) => duckdbOf(await engine()).parseSqlAst(sql)

async function stmts(sql: string): Promise<SqlAstStatement[]> {
  const parsed = await parseAst(sql)
  if (parsed.kind !== 'parsed') throw new Error(`Parse failed: ${parsed.message}`)
  return parsed.statements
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
  {
    table: 'raw.small',
    rows: 500,
    columns: colSpecs('id INTEGER, created_at TIMESTAMP, amount DOUBLE, payload JSON'),
  },
]
const ORDER_COLS = new Map<string, readonly string[]>([
  ['raw.orders', 'id user_id region status channel amount created_at updated_at payload'.split(' ')],
])

describe('etlo-native rules', () => {
  test('partition-by-fallback', async () => {
    const run = async (sql: string, partitionBy: string | null) =>
      checkPartitionByFallback({
        parsed: await parseAst(sql),
        partitionBy,
        tableColumns: ORDER_COLS,
        diagnosePartitionSafety,
        where: 'm',
      })

    const win = await run(
      'select id, created_at, row_number() over (order by created_at) as rn from raw.orders',
      'created_at',
    )
    const uni = await run(
      'select id, created_at from raw.orders union select id, created_at from raw.orders',
      'created_at',
    )
    const mon = await run(
      "select date_trunc('month', created_at) as created_at, count(*) as n from raw.orders group by 1",
      'created_at',
    )
    const gb = await run('select created_at, sum(amount) as total from raw.orders', 'created_at')

    expect(codes(win)).toEqual(['partition-by-fallback'])
    expect(win[0]?.message).toContain('window function')
    expect(codes(uni)).toEqual(['partition-by-fallback'])
    expect(uni[0]?.fix).toContain('UNION ALL')
    expect(codes(mon)).toEqual(['partition-by-fallback'])
    expect(mon[0]?.message).toContain('non-date-preserving')
    expect(codes(gb)).toEqual(['partition-by-fallback'])
    expect(gb[0]?.fix).toContain('GROUP BY')
    expect(
      await run('select created_at::date as day, sum(amount) as s from raw.orders group by 1', 'day'),
    ).toEqual([])
    expect(await run('select id, created_at from raw.orders limit 10', null)).toEqual([])
  })

  test('missing-partition-by', async () => {
    const outCols = new Map<string, ColumnSemanticType>([
      ['id', 'OTHER'],
      ['updated_at', 'TIMESTAMP'],
      ['created_at', 'TIMESTAMP'],
    ])
    const safe = await parseAst('select id, updated_at, created_at from raw.orders')
    const limited = await parseAst('select id, created_at from raw.orders limit 100')
    const run = (parsed: typeof safe, builtRows: number, partitionBy?: string) =>
      checkMissingPartitionBy({
        parsed,
        partitionBy,
        builtRows,
        outputColumns: outCols,
        tableColumns: ORDER_COLS,
        diagnosePartitionSafety,
        where: 'm',
      })

    const hit = run(safe, 80_000)
    expect(codes(hit)).toEqual(['missing-partition-by'])
    expect(hit[0]?.fix).toContain('partitionBy: "created_at"')
    expect(run(safe, 10_000)).toEqual([])
    expect(run(safe, 80_000, 'created_at')).toEqual([])
    expect(run(limited, 80_000)).toEqual([])
  })

  test('unbounded-kpi-period', async () => {
    const catalog = buildCatalogIndex(RAW)
    const raw =
      'select sum(amount) filter (where {{period: created_at}}) as cur, sum(amount) filter (where {{period.previous: created_at}}) as prev from raw.orders'
    const comp =
      "select sum(amount) filter (where created_at >= timestamp '2025-02-01') as cur, sum(amount) filter (where created_at >= timestamp '2025-01-01') as prev from raw.orders"

    const hit = checkUnboundedKpiPeriod(raw, await stmts(comp), catalog, 'widget:kpi')
    expect(codes(hit)).toEqual(['unbounded-kpi-period'])
    expect(hit[0]?.fix).toContain('WHERE ({{period: created_at}} OR {{period.previous: created_at}})')
    expect(
      checkUnboundedKpiPeriod(
        raw,
        await stmts(`${comp} where created_at >= timestamp '2025-01-01'`),
        catalog,
        'w',
      ),
    ).toEqual([])
    expect(
      codes(checkUnboundedKpiPeriod(raw, await stmts(comp.replace('raw.orders', 'raw.small')), catalog, 'w')),
    ).toEqual(['unbounded-kpi-period'])
  })

  test('widget-hot-json', async () => {
    const catalog = buildCatalogIndex(RAW)
    const run = async (sql: string) => checkWidgetHotJson(await stmts(sql), catalog, 'widget:w')

    const wHit = await run("select count(*) from raw.orders where payload->>'$.type' = 'card'")
    const gHit = await run("select payload->'$.kind' as k, count(*) from raw.orders group by 1")
    const jHit = await run(
      "select count(*) from raw.orders o join raw.customers c on json_extract_string(o.payload, '$.t') = c.tier",
    )

    expect(codes(wHit)).toEqual(['widget-hot-json'])
    expect(wHit[0]?.message).toContain('WHERE')
    expect(codes(gHit)).toEqual(['widget-hot-json'])
    expect(gHit[0]?.message).toContain('GROUP BY')
    expect(codes(jHit)).toEqual(['widget-hot-json'])
    expect(jHit[0]?.message).toContain('JOIN ON')
    expect(await run("select id, payload->>'$.type' as t from raw.orders limit 10")).toEqual([])
    expect(await run("select count(*) from raw.small where payload->>'$.type' = 'card'")).toEqual([])
  })

  test('dashboard-duplicate-scan', () => {
    const catalog = buildCatalogIndex([
      ...RAW,
      { table: 'models.clean', rows: 200_000, columns: ['id INTEGER'] },
    ])
    const mk = (t: string, hasJoinOrAgg = true) => [
      { widgetId: 'w1', tables: [t], hasJoinOrAgg: true },
      { widgetId: 'w2', tables: [t, 'raw.customers'], hasJoinOrAgg: true },
      { widgetId: 'w3', tables: [t], hasJoinOrAgg },
    ]
    const hit = checkDashboardDuplicateScan(mk('raw.orders'), catalog, 'exec')
    expect(hit).toHaveLength(1)
    expect(hit[0]?.code).toBe('dashboard-duplicate-scan')
    expect(hit[0]?.where).toBe('dashboard:exec')
    expect(checkDashboardDuplicateScan(mk('models.clean'), catalog, 'exec')).toEqual([])
    expect(checkDashboardDuplicateScan(mk('raw.orders', false), catalog, 'exec')).toEqual([])
  })

  test('unused-wide-columns', async () => {
    const cols = colSpecs(
      'id INTEGER, amount DOUBLE, payload JSON, notes VARCHAR, tags VARCHAR[], region VARCHAR',
    )
    const entries: CatalogEntry[] = [...RAW, { table: 'models.wide', rows: 150_000, columns: cols }]
    const models: ModelDef[] = [
      { name: 'wide', sql: 'select id, amount, payload, notes, region from raw.orders' },
    ]
    const run = async (sqls: readonly string[]) =>
      checkUnusedWideColumns({
        modelName: 'wide',
        builtRows: 150_000,
        columns: cols,
        graph: await makeGraph(entries, { models, dashboards: sqls.length > 0 ? [dash('d1', sqls)] : [] }),
        where: 'models.wide',
      })

    const hit = await run(['select region, sum(amount) as s from models.wide group by 1'])
    expect(codes(hit)).toEqual(['unused-wide-columns'])
    expect(hit[0]?.message).toContain('payload')
    expect(await run([])).toEqual([])
    expect(await run(['select * from models.wide where broken syntax (('])).toEqual([])
    expect(
      await run([
        'select region, payload, notes, tags, sum(amount) as s from models.wide group by 1, 2, 3, 4',
      ]),
    ).toEqual([])
  })

  test('dashboard filter and layout mechanical lints (ignoresFilters defaults, blank select, grain auto, text blocks)', () => {
    const filters = [
      { id: 'period', label: 'Period', type: 'date_range' as const, default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain' as const },
      { id: 'region', label: 'Region', type: 'select' as const, default: { exclude: ['Internal'] } },
      { id: 'owner', label: 'Owner', type: 'select' as const, multiple: true, default: [null, ''] },
    ]
    const kpi = { id: 'global', title: 'Global', type: 'kpi' as const, metric: 'rev', ignoresFilters: true }
    expect(codes(checkIgnoresFiltersDefaults(kpi, filters, 'widget:global'))).toEqual([
      'ignores-filters-keeps-defaults',
    ])
    expect(
      checkIgnoresFiltersDefaults({ ...kpi, ignoresFilters: ['region'] }, filters, 'widget:global'),
    ).toEqual([])
    expect(codes(checkSelectBlankDefault(filters))).toEqual(['select-blank-default'])
    expect(codes(checkGrainAutoDefault(filters))).toEqual(['grain-missing-auto-default'])
    expect(
      checkGrainAutoDefault([
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' },
      ]),
    ).toEqual([])
    expect(
      codes(
        checkExcessiveTextBlocks({
          id: 'noisy',
          title: 'Noisy',
          blocks: [{ id: 't1', type: 'text', markdown: 'A' }, { id: 't2', type: 'text', markdown: 'B' }, kpi],
        }),
      ),
    ).toEqual(['excessive-text-blocks'])
  })

  test('missing-explore-rows and missing-explore-breakdowns enforce Explore metadata with clean exclusions', async () => {
    const entries: CatalogEntry[] = [
      {
        table: 'models.orders',
        rows: 1_000,
        columns: [
          'order_id INTEGER',
          'created_at TIMESTAMP',
          'amount DOUBLE',
          'region VARCHAR',
          'plan VARCHAR',
        ],
      },
      {
        table: 'models.totals',
        rows: 24,
        columns: ['month DATE', 'revenue DOUBLE', 'orders INTEGER'],
      },
    ]
    const catalog = buildCatalogIndex(entries)
    const plainSql = await stmts('select region, sum(amount) as rev from models.orders group by 1')
    const unionSql = await stmts(
      "select 'A' as step, sum(amount) as v from models.orders union all select 'B', 1",
    )
    const totalsSql = await stmts('select month, revenue from models.totals order by 1')

    expect(
      codes(
        checkWidgetExplore(
          plainSql,
          catalog,
          entries,
          { id: 'rev', title: 'Rev', type: 'bar', x: 'region', y: 'rev', sql: 'select 1' },
          'widget:rev',
        ),
      ),
    ).toEqual(['missing-explore-rows'])
    expect(
      checkWidgetExplore(
        plainSql,
        catalog,
        entries,
        { id: 'tbl', title: 'Tbl', type: 'table', sql: 'select 1' },
        'widget:tbl',
      ),
    ).toEqual([])
    expect(
      checkWidgetExplore(
        plainSql,
        catalog,
        entries,
        { id: 'wf', title: 'WF', type: 'waterfall', x: 'step', y: 'v', sql: 'select 1' },
        'widget:wf',
      ),
    ).toEqual([])
    expect(
      checkWidgetExplore(
        unionSql,
        catalog,
        entries,
        { id: 'u', title: 'U', type: 'bar', x: 'step', y: 'v', sql: 'select 1' },
        'widget:u',
      ),
    ).toEqual([])

    const withRows = {
      id: 'rev',
      title: 'Rev',
      type: 'bar' as const,
      x: 'region',
      y: 'rev',
      rows: 'select order_id, region, plan, amount from models.orders',
      sql: 'select region, sum(amount) as rev from rows group by 1',
    }
    const bdWarn = checkWidgetExplore(plainSql, catalog, entries, withRows, 'widget:rev')
    expect(codes(bdWarn)).toEqual(['missing-explore-breakdowns'])
    expect(bdWarn[0]?.fix).toContain('plan')

    expect(
      checkWidgetExplore(
        plainSql,
        catalog,
        entries,
        { ...withRows, breakdowns: [{ column: 'plan' }] },
        'widget:rev',
      ),
    ).toEqual([])
    expect(
      checkWidgetExplore(plainSql, catalog, entries, { ...withRows, y: ['rev', 'orders'] }, 'widget:rev'),
    ).toEqual([])
    expect(
      checkWidgetExplore(
        plainSql,
        catalog,
        entries,
        { ...withRows, type: 'pivot', series: 'plan' },
        'widget:rev',
      ),
    ).toEqual([])
    expect(
      checkWidgetExplore(
        totalsSql,
        catalog,
        entries,
        {
          id: 'tot',
          title: 'Tot',
          type: 'line',
          x: 'month',
          y: 'revenue',
          rows: 'select month, revenue from models.totals',
          sql: 'select month, sum(revenue) as revenue from rows group by 1 order by 1',
        },
        'widget:tot',
      ),
    ).toEqual([])
  })
})
