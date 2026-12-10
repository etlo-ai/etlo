import { afterEach, describe, expect, test } from 'bun:test'
import { jsonOutputOf, localAccessToken, mcpClient, outputOf } from './mcp-fixtures.ts'
import { cleanup, openTestEngine, owner, serveTestEngine } from '../testing/harness.ts'

afterEach(cleanup)

describe('MCP metric discovery and query_metric', () => {
  test('exposes metrics in get_workspace_context, metadata in get_model, list_metrics, and read-only query_metric with trust envelope', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00.000Z') })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-15', 'EMEA', true, 100.0),
        (2, date '2026-02-15', 'US',   true, 300.0)
      ) t(id, closed_at, country_region, is_won, amount)`,
      {
        description: 'Canonical deals',
        timeColumn: 'closed_at',
        dimensions: { region: { label: 'Region', column: 'country_region' } },
        notes: 'Test note',
      },
    )
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
      category: 'Revenue',
      defaultGrain: 'month',
      defaultPeriod: '2026-01-01..2026-03-31',
      target: 1000,
      format: 'currency',
    })

    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const ctx = jsonOutputOf(await client.callTool({ name: 'get_workspace_context', arguments: {} })) as {
      models: { name: string; description?: string; timeColumn?: string; dimensions?: string[] }[]
      metrics: {
        id: string
        label: string
        category?: string
        defaultGrain?: string
        defaultPeriod?: string
        target?: number
      }[]
    }
    expect(ctx.models.find((m) => m.name === 'deals')).toMatchObject({
      name: 'deals',
      description: 'Canonical deals',
      timeColumn: 'closed_at',
      dimensions: ['region'],
    })
    expect(ctx.metrics).toContainEqual(
      expect.objectContaining({
        id: 'won_revenue',
        label: 'Won Revenue',
        category: 'Revenue',
        defaultGrain: 'month',
        defaultPeriod: '2026-01-01..2026-03-31',
        target: 1000,
      }),
    )

    const modelRes = jsonOutputOf(
      await client.callTool({ name: 'get_model', arguments: { names: ['deals'] } }),
    ) as {
      models: {
        name: string
        description?: string
        timeColumn?: string
        dimensions?: Record<string, unknown>
        notes?: string
      }[]
    }
    expect(modelRes.models[0]).toMatchObject({
      name: 'deals',
      description: 'Canonical deals',
      timeColumn: 'closed_at',
      dimensions: { region: { label: 'Region', column: 'country_region' } },
      notes: 'Test note',
    })

    const listed = jsonOutputOf(await client.callTool({ name: 'list_metrics', arguments: {} })) as {
      metrics: { id: string }[]
    }
    expect(listed.metrics.map((m) => m.id)).toEqual(['won_revenue'])

    const queried = jsonOutputOf(
      await client.callTool({
        name: 'query_metric',
        arguments: { metric: 'won_revenue', grain: null, breakdown: 'region' },
      }),
    ) as {
      rows: Record<string, unknown>[]
      target?: number
      sql: string
      trust: { timezone: string }
    }
    expect(queried.rows).toEqual([
      { region: 'EMEA', value: 100 },
      { region: 'US', value: 300 },
    ])
    expect(queried.target).toBe(1000)
    expect(queried.sql).toContain('is_won')
    expect(queried.trust.timezone).toBeTruthy()

    const bad = await client.callTool({
      name: 'query_metric',
      arguments: { metric: 'won_revenue', breakdown: 'nope' },
    })
    expect(bad.isError).toBe(true)
    expect(outputOf(bad)).toMatch(/nope.*region/i)
  })

  test('exposes derived metrics through get_workspace_context, list_metrics, and query_metric with self-correcting refusals', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00.000Z') })
    await engine.saveModel(
      owner,
      'ad_spend_daily',
      `select * from (values
        (date '2026-01-10', 'EMEA', 'google', 600.0),
        (date '2026-01-15', 'US',   'meta',   400.0)
      ) t(spend_date, geo_region, channel, spend)`,
      {
        timeColumn: 'spend_date',
        dimensions: {
          region: { label: 'Region', column: 'geo_region' },
          channel: { label: 'Channel' },
        },
      },
    )
    await engine.saveModel(
      owner,
      'customers',
      `select * from (values
        (1, date '2026-01-12', 'EMEA', 'pro'),
        (2, date '2026-01-14', 'EMEA', 'pro'),
        (3, date '2026-01-18', 'EMEA', 'smb'),
        (4, date '2026-01-20', 'US',   'smb')
      ) t(id, signup_date, country_region, plan)`,
      {
        timeColumn: 'signup_date',
        dimensions: {
          region: { label: 'Region', column: 'country_region' },
          plan: { label: 'Plan' },
        },
      },
    )
    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Ad Spend',
      model: 'ad_spend_daily',
      sql: 'sum(spend)',
    })
    await engine.saveMetric(owner, {
      id: 'new_customers',
      label: 'New Customers',
      model: 'customers',
      sql: 'count(*)',
    })
    await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
      category: 'Growth',
      defaultPeriod: '2026-01-01..2026-01-31',
      target: 250,
      format: 'currency',
    })

    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const ctx = jsonOutputOf(await client.callTool({ name: 'get_workspace_context', arguments: {} })) as {
      metrics: { id: string; metrics?: Record<string, string>; target?: number; category?: string }[]
    }
    expect(ctx.metrics).toContainEqual(
      expect.objectContaining({
        id: 'cac',
        metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
        category: 'Growth',
        target: 250,
      }),
    )

    const byModel = jsonOutputOf(
      await client.callTool({ name: 'list_metrics', arguments: { model: 'ad_spend_daily' } }),
    ) as { metrics: { id: string }[] }
    expect(byModel.metrics.map((m) => m.id)).toEqual(['ad_spend', 'cac'])

    const queried = jsonOutputOf(
      await client.callTool({
        name: 'query_metric',
        arguments: { metric: 'cac', breakdown: 'region' },
      }),
    ) as {
      rows: Record<string, unknown>[]
      target?: number
      sql: string
      tables: string[]
      trust: { timezone: string }
    }
    expect(queried.rows).toEqual([
      { region: 'EMEA', value: 200 },
      { region: 'US', value: 400 },
    ])
    expect(queried.target).toBe(250)
    expect(queried.sql).toContain('FULL OUTER JOIN')
    expect(queried.tables).toEqual(['models.ad_spend_daily', 'models.customers'])
    expect(queried.trust.timezone).toBeTruthy()

    const unshared = await client.callTool({
      name: 'query_metric',
      arguments: { metric: 'cac', breakdown: 'channel' },
    })
    expect(unshared.isError).toBe(true)
    expect(outputOf(unshared)).toMatch(/channel.*shared.*region/i)
  })
})
