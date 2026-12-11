import { afterEach, describe, expect, test } from 'bun:test'
import { METRIC_WIDGETS } from '../../agent/project-instructions.ts'
import type { SqlAstStatement } from '../../db/sql-ast.ts'
import type { DashboardDef, WidgetDef } from '../../shared/types.ts'
import { cleanup, duckdbOf, openTestEngine } from '../../testing/harness.ts'
import { buildCatalogIndex } from './ast.ts'
import { compileWidgetForLint } from './context.ts'
import { checkPreferMetricWidget } from './metric-widget-rule.ts'

afterEach(cleanup)

async function parseStatements(sql: string, engine: Awaited<ReturnType<typeof openTestEngine>>) {
  const parsed = await duckdbOf(engine).parseSqlAst(sql)
  if (parsed.kind !== 'parsed') throw new Error(`Failed to parse SQL: ${sql}`)
  return parsed.statements
}

describe('prefer-metric-widget lint rule and agent metric guidance', () => {
  test('flags raw SQL charts duplicating existing metrics on large models and stays silent on small models or tables', async () => {
    const engine = await openTestEngine({ blank: true })
    const largeCatalog = buildCatalogIndex([
      {
        table: 'models.order_lines',
        rows: 250_000,
        columns: ['created_at', 'region', 'net_sales_usd', 'refund_usd', 'cogs_usd', 'is_valid'],
      },
    ])
    const smallCatalog = buildCatalogIndex([
      {
        table: 'models.order_lines',
        rows: 5_000,
        columns: ['created_at', 'region', 'net_sales_usd', 'refund_usd', 'cogs_usd', 'is_valid'],
      },
    ])

    const metricAsts = new Map<string, readonly SqlAstStatement[]>([
      [
        'metric:net_revenue',
        await parseStatements(
          'SELECT sum(net_sales_usd - refund_usd) AS _v FROM models."order_lines" WHERE is_valid',
          engine,
        ),
      ],
      [
        'metric:gross_profit',
        await parseStatements(
          'SELECT sum(net_sales_usd - refund_usd - cogs_usd) AS _v FROM models."order_lines" WHERE is_valid',
          engine,
        ),
      ],
    ])

    const filters: DashboardDef['filters'] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_90_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
    ]

    const dualAxisBar: WidgetDef = {
      id: 'rev_margin',
      title: 'Net revenue and margin',
      type: 'bar',
      rows: 'select created_at, net_sales_usd, refund_usd, cogs_usd from models.order_lines where is_valid and {{period: created_at}}',
      sql: 'select {{grain: created_at}} as bucket, sum(net_sales_usd - refund_usd) as net_revenue, sum(net_sales_usd - refund_usd - cogs_usd) as profit from rows group by 1 order by 1',
      x: 'bucket',
      y: ['net_revenue', 'profit'],
    }
    const compiled = compileWidgetForLint(dualAxisBar, filters)
    expect(compiled).not.toBeNull()
    const stmts = await parseStatements(compiled?.sql ?? '', engine)

    const parseSqlAst = (sql: string) => duckdbOf(engine).parseSqlAst(sql)
    const largeWarnings = await checkPreferMetricWidget({
      statements: stmts,
      catalog: largeCatalog,
      widget: dualAxisBar,
      filters,
      metricAsts,
      parseSqlAst,
      where: 'widget:rev_margin',
    })
    expect(largeWarnings).toHaveLength(1)
    expect(largeWarnings[0]?.code).toBe('prefer-metric-widget')
    expect(largeWarnings[0]?.message).toContain('net_revenue')
    expect(largeWarnings[0]?.message).toContain('gross_profit')
    expect(largeWarnings[0]?.fix).toContain('metrics:')

    const smallWarnings = await checkPreferMetricWidget({
      statements: stmts,
      catalog: smallCatalog,
      widget: dualAxisBar,
      filters,
      metricAsts,
      parseSqlAst,
      where: 'widget:rev_margin',
    })
    expect(smallWarnings).toHaveLength(0)

    const tableWidget: WidgetDef = { ...dualAxisBar, id: 'tbl', type: 'table' }
    expect(
      await checkPreferMetricWidget({
        statements: stmts,
        catalog: largeCatalog,
        widget: tableWidget,
        filters,
        metricAsts,
        parseSqlAst,
        where: 'widget:tbl',
      }),
    ).toHaveLength(0)

    const filteredDiffPredicate: WidgetDef = {
      id: 'emea_only',
      title: 'EMEA net revenue',
      type: 'kpi',
      sql: "select sum(net_sales_usd - refund_usd) as value from models.order_lines where is_valid and region = 'EMEA' and {{period: created_at}}",
    }
    const filteredCompiled = compileWidgetForLint(filteredDiffPredicate, filters)
    const filteredStmts = await parseStatements(filteredCompiled?.sql ?? '', engine)
    expect(
      await checkPreferMetricWidget({
        statements: filteredStmts,
        catalog: largeCatalog,
        widget: filteredDiffPredicate,
        filters,
        metricAsts,
        parseSqlAst,
        where: 'widget:emea_only',
      }),
    ).toHaveLength(0)

    const unrelatedWidget: WidgetDef = {
      id: 'custom_cnt',
      title: 'Distinct regions',
      type: 'kpi',
      sql: 'select count(distinct region) as value from models.order_lines',
    }
    const unrelatedStmts = await parseStatements(unrelatedWidget.sql ?? '', engine)
    expect(
      await checkPreferMetricWidget({
        statements: unrelatedStmts,
        catalog: largeCatalog,
        widget: unrelatedWidget,
        filters,
        metricAsts,
        parseSqlAst,
        where: 'widget:custom_cnt',
      }),
    ).toHaveLength(0)
  })

  test('documents dual-axis multi-metric charts and automatic large-model rollups in agent instructions', () => {
    expect(METRIC_WIDGETS).toContain('mark: "line"')
    expect(METRIC_WIDGETS).toContain('axis: "right"')
    expect(METRIC_WIDGETS).toContain('rolled-up')
  })
})
