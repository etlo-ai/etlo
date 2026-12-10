import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../engine.ts'
import { cleanup, demoEngine, owner, serveTestEngine, workspaceOf } from '../testing/harness.ts'
import { jsonOutputOf, localAccessToken, mcpClient, outputOf } from './mcp-fixtures.ts'

afterEach(cleanup)

interface StreamOfTable {
  source: string
  stream: string
  health: string
  lastSucceededAt: string | null
}

interface LineageRead {
  target: { table: string; tableKind: string; column: string | null; stream?: StreamOfTable }
  upstream: {
    tables: { table: string; kind: string; direct: boolean; stream?: StreamOfTable }[]
    columns: string[]
    filters: { column: string; clauses: string[] }[]
  }
  downstream: {
    models: { model: string; column: string | null; via: string; direct: boolean }[]
    widgets: { dashboard: string; widget: string; title: string; column: string | null; via: string }[]
    liveValues: { dashboard: string; block: string; liveValue: string }[]
  }
  columns?: { column: string; upstream: string[] }[]
}

interface ModelRead {
  models: {
    name: string
    build: string
    sql?: string
    partitionBy?: string
    error?: string
    dependencies?: string[]
    lineage?: Omit<LineageRead, 'target'>
  }[]
}

interface DashboardRead {
  id: string
  filters: { id: string; default?: unknown }[]
  blocks: { id: string; type: string; sql?: string; markdown?: string }[]
  liveValues: { block: string; liveValue: string; state: string; value?: unknown }[]
}

interface WidgetRead {
  widget: { id: string }
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  comparison: { kind: string; from: string | null; to: string | null } | null
  appliedFilters: string[]
  cached: boolean
  tables: string[]
  sql: string
}

interface QueryRead {
  columns: string[]
  rows: Record<string, unknown>[]
  truncated: boolean
  durationMs: number
  tables: string[]
}

async function clientOf(engine: Engine) {
  const { token } = await localAccessToken(engine)
  return mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)
}

async function dashboardValue(engine: Engine, widgetId: string, filters?: Record<string, string>) {
  const view = await engine.dashboard(owner, 'sales', filters)
  return view.widgets.find((widget) => widget.id === widgetId)?.result?.rows[0]?.value
}

describe('get_model over the MCP server', () => {
  test("returns each named model's SQL, build and dependencies, a failed build with its error, and an unknown name in its own entry", async () => {
    const engine = await demoEngine()
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'broken.sql'),
      'select * from demo.no_such_table',
    )
    await engine.dashboard(owner, 'sales')
    const client = await clientOf(engine)

    const { models } = jsonOutputOf(
      await client.callTool({ name: 'get_model', arguments: { names: ['deals', 'broken', 'nope'] } }),
    ) as ModelRead

    expect(models[0]).toMatchObject({
      name: 'deals',
      build: 'built',
      dependencies: ['demo.company', 'demo.deal', 'demo.owner'],
    })
    expect(models[0]?.sql).toContain('demo.deal')
    expect(models[0]?.lineage?.columns).toContainEqual({ column: 'amount', upstream: ['demo.deal.amount'] })
    expect(models[0]?.lineage?.columns).toContainEqual({ column: 'owner', upstream: ['demo.owner.name'] })
    expect(models[0]?.lineage?.upstream.tables).toContainEqual({
      table: 'demo.deal',
      kind: 'source',
      direct: true,
      stream: { source: 'demo', stream: 'deal', health: 'fresh', lastSucceededAt: expect.any(String) },
    })
    expect(models[0]?.lineage?.downstream.models).toContainEqual(
      expect.objectContaining({ model: 'monthly_revenue', via: 'projection' }),
    )
    expect(models[0]?.lineage?.downstream.widgets).toContainEqual(
      expect.objectContaining({ dashboard: 'sales', widget: 'won_revenue' }),
    )
    expect(models[1]).toMatchObject({ name: 'broken', build: 'failed' })
    expect(models[1]?.error).toContain('no_such_table')
    expect(models[2]).toMatchObject({ name: 'nope', build: 'unknown' })
    expect(models[2]?.error).toContain('Models: ')
  })

  test('exposes partitionBy on partitioned models in get_model and get_workspace_context, omitting it when unset', async () => {
    const engine = await demoEngine()
    await engine.saveModel(
      owner,
      'daily_deals',
      'select closed_at::date as closed_date, sum(amount) as total from models.deals where closed_at is not null group by 1',
      { partitionBy: 'closed_date' },
    )
    const client = await clientOf(engine)

    const { models } = jsonOutputOf(
      await client.callTool({ name: 'get_model', arguments: { names: ['daily_deals', 'deals'] } }),
    ) as ModelRead
    expect(models[0]).toMatchObject({ name: 'daily_deals', partitionBy: 'closed_date', build: 'built' })
    expect(models[1]?.partitionBy).toBeUndefined()

    const context = jsonOutputOf(await client.callTool({ name: 'get_workspace_context', arguments: {} })) as {
      models: { name: string; partitionBy?: string }[]
    }
    expect(context.models.find((m) => m.name === 'daily_deals')?.partitionBy).toBe('closed_date')
    expect(context.models.find((m) => m.name === 'deals')?.partitionBy).toBeUndefined()
  })
})

describe('get_dashboard over the MCP server', () => {
  test('returns the filters, the blocks and the live values resolved at the default filter values', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)

    const read = jsonOutputOf(
      await client.callTool({ name: 'get_dashboard', arguments: { id: 'sales' } }),
    ) as DashboardRead

    expect(read.filters.map((filter) => filter.id)).toEqual(['period', 'owner'])
    expect(read.blocks.find((block) => block.id === 'won_revenue')?.sql).toContain('models.deals')
    const won = read.liveValues.find((live) => live.liveValue.includes('won_revenue.value'))
    expect(won).toMatchObject({ block: 'intro', state: 'value' })
    expect(won?.value).toBe(await dashboardValue(engine, 'won_revenue'))

    const unknown = await client.callTool({ name: 'get_dashboard', arguments: { id: 'nope' } })
    expect(unknown.isError).toBe(true)
    expect(outputOf(unknown)).toContain('Unknown dashboard')
  })
})

describe('query_widget over the MCP server', () => {
  test('answers what the dashboard shows, through its cache, with its comparison, tables and compiled SQL', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)
    const call = (filters?: Record<string, string>) =>
      client.callTool({
        name: 'query_widget',
        arguments: { dashboardId: 'sales', widgetId: 'won_revenue', ...(filters ? { filters } : {}) },
      })

    const atDefaults = jsonOutputOf(await call()) as WidgetRead
    expect(atDefaults.rows[0]?.value).toBe(await dashboardValue(engine, 'won_revenue'))
    expect(atDefaults.comparison).toMatchObject({ kind: 'previous' })
    expect(atDefaults.appliedFilters).toContain('period')
    expect(atDefaults.tables).toEqual(['models.deals'])
    expect(atDefaults.sql).toContain('models.deals')
    expect(atDefaults.sql).not.toContain('{{')
    expect((jsonOutputOf(await call()) as WidgetRead).cached).toBe(true)

    const allTime = jsonOutputOf(await call({ period: 'all_time' })) as WidgetRead
    expect(allTime.rows[0]?.value).toBe(await dashboardValue(engine, 'won_revenue', { period: 'all_time' }))
    expect(allTime.rows[0]?.value).not.toBe(atDefaults.rows[0]?.value)
    expect(allTime.comparison).toEqual({ kind: 'previous', from: null, to: null })
  })

  test('refuses an unknown widget, an unknown filter and a filter value the dashboard cannot use, saying what it takes', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)
    const call = async (widgetId: string, filters: Record<string, string>) => {
      const result = await client.callTool({
        name: 'query_widget',
        arguments: { dashboardId: 'sales', widgetId, filters },
      })
      expect(result.isError).toBe(true)
      return outputOf(result)
    }

    expect(await call('nope', {})).toContain('won_revenue')
    expect(await call('won_revenue', { region: 'emea' })).toContain('period, owner')
    expect(await call('won_revenue', { period: 'next tuesday' })).toContain('period:')
  })
})

describe('run_query over the MCP server', () => {
  test('returns 50 rows by default and at most 100, with cells cut to 200 characters, the tables read and the duration', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)
    const run = (args: Record<string, unknown>) => client.callTool({ name: 'run_query', arguments: args })

    const byDefault = jsonOutputOf(await run({ sql: 'select * from demo.deal' })) as QueryRead
    expect(byDefault.rows).toHaveLength(50)
    expect(byDefault.truncated).toBe(true)
    expect(byDefault.tables).toEqual(['demo.deal'])
    expect(byDefault.durationMs).toBeGreaterThanOrEqual(0)
    const most = jsonOutputOf(await run({ sql: 'from wh.demo.deal', maxRows: 100 })) as QueryRead
    expect(most.rows).toHaveLength(100)
    expect((await run({ sql: 'select * from demo.deal', maxRows: 101 })).isError).toBe(true)

    const long = jsonOutputOf(
      await run({ sql: "select repeat('x', 500) as text, [repeat('y', 300)] as list" }),
    ) as QueryRead
    expect(long.rows[0]?.text).toBe(`${'x'.repeat(200)}…`)
    expect(String(long.rows[0]?.list)).toHaveLength(201)
    expect(long.tables).toEqual([])
  })
})

describe('get_lineage over the MCP server', () => {
  test('traces a source column through models to widgets and live values, and a model column back to its source columns with their stream health', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)
    const lineage = async (args: Record<string, string>) =>
      jsonOutputOf(await client.callTool({ name: 'get_lineage', arguments: args })) as LineageRead
    const [deal] = (await engine.sourceStatuses(owner))[0]!.tables.filter(
      (table) => table.name === 'demo.deal',
    )
    const dealStream = { source: 'demo', stream: 'deal', health: 'fresh', lastSucceededAt: deal!.updatedAt }

    const amount = await lineage({ table: 'demo.deal', column: 'amount' })
    expect(amount.target).toEqual({
      table: 'demo.deal',
      tableKind: 'source',
      column: 'amount',
      stream: dealStream,
    })
    expect(amount.downstream.models).toContainEqual({
      model: 'deals',
      column: 'amount',
      via: 'projection',
      direct: true,
    })
    expect(amount.downstream.widgets).toContainEqual({
      dashboard: 'sales',
      widget: 'won_revenue',
      title: 'Won revenue',
      column: 'value',
      via: 'projection',
    })
    expect(amount.downstream.liveValues.map((live) => live.block)).toContain('intro')

    const revenue = await lineage({ table: 'models.monthly_revenue', column: 'won_revenue' })
    expect(revenue.upstream.columns).toContain('demo.deal.amount')
    expect(revenue.upstream.tables).toContainEqual({
      table: 'demo.deal',
      kind: 'source',
      direct: false,
      stream: dealStream,
    })
    expect(revenue.upstream.tables).toContainEqual({ table: 'models.deals', kind: 'model', direct: true })

    const whole = await lineage({ table: 'models.deals' })
    expect(whole.columns).toContainEqual({ column: 'company', upstream: ['demo.company.name'] })
    expect(JSON.stringify(whole).length).toBeLessThan(4_000)
  })

  test('names the tables it knows when the table is unknown', async () => {
    const engine = await demoEngine()
    const client = await clientOf(engine)
    const unknown = await client.callTool({ name: 'get_lineage', arguments: { table: 'demo.nope' } })
    expect(unknown.isError).toBe(true)
    expect(outputOf(unknown)).toContain('demo.deal')
  })
})
