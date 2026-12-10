import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localAccessToken, mcpClient, outputOf } from '../mcp/mcp-fixtures.ts'
import {
  anyoneAs,
  cleanup,
  onCleanup,
  openTestEngine,
  owner,
  saveSourceSecrets,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { APP_SECRET_SCOPE } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

async function engineWithMetricModel() {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await rm(join(root, 'metrics'), { recursive: true, force: true })
  await mkdir(join(root, 'metrics'), { recursive: true })
  await rm(join(root, 'dashboards', 'sales.json'), { force: true })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', true, 100.0),
      (2, date '2026-01-15', 'US',   true, 200.0)
    ) t(id, closed_at, region, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: { region: { label: 'Region' } },
    },
  )
  return engine
}

describe('metric secret masking across compiled SQL and unreadable diagnostics', () => {
  test('masks workspace secrets in compiled metric SQL across query_metric, dashboard, stream, explore, and unreadable metric diagnostics', async () => {
    const SOURCE_SECRET = 'METRIC_SQL_SECRET_99'
    const engine = await engineWithMetricModel()
    const { spec } = keyApi('right')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: SOURCE_SECRET })

    await engine.saveMetric(owner, {
      id: 'secret_lit_rev',
      label: 'Secret Lit Rev',
      model: 'deals',
      sql: `sum(case when region != '${SOURCE_SECRET}' then amount else 0 end)`,
      rows: `region != '${SOURCE_SECRET}'`,
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveDashboard(owner, {
      id: 'secret_dash',
      title: 'Secret Metric Dash',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [{ id: 'w1', title: 'Rev', type: 'line', metric: 'secret_lit_rev' }],
    })

    const queried = await engine.queryMetric(viewer, {
      metric: 'secret_lit_rev',
      filters: { region: SOURCE_SECRET },
    })
    expect(queried.sql).not.toContain(SOURCE_SECRET)
    expect(queried.sql).toContain('***')

    const { token } = await localAccessToken(engine)
    const server = serveTestEngine(engine, 't', anyoneAs(viewer))
    const client = await mcpClient(new URL('/mcp', server.url), token)
    const mcpQuery = await client.callTool({
      name: 'query_metric',
      arguments: { metric: 'secret_lit_rev' },
    })
    expect(outputOf(mcpQuery)).not.toContain(SOURCE_SECRET)
    expect(outputOf(mcpQuery)).toContain('***')

    const dash = await engine.dashboard(viewer, 'secret_dash', { region: [SOURCE_SECRET] })
    expect(JSON.stringify(dash.widgets)).not.toContain(SOURCE_SECRET)
    expect(dash.widgets[0]?.metricInfo?.compiledSql).toContain('***')

    const streamed = await engine.streamDashboard(viewer, 'secret_dash', {
      filters: { region: [SOURCE_SECRET] },
    })
    const streamedFrames: unknown[] = [...streamed.meta.widgets]
    await streamed.streamWidgets((frame) => streamedFrames.push(frame))
    expect(JSON.stringify(streamedFrames)).not.toContain(SOURCE_SECRET)

    const explored = await engine.explore(viewer, 'secret_dash', {
      widgetId: 'w1',
      filters: { region: [SOURCE_SECRET] },
    })
    expect(explored.sql).not.toContain(SOURCE_SECRET)
    expect(explored.widget.metricInfo?.compiledSql).not.toContain(SOURCE_SECRET)
    expect(explored.widget.metricInfo?.compiledSql).toContain('***')
    expect(JSON.stringify(explored.widget.metricInfo)).not.toContain(SOURCE_SECRET)

    await writeFile(
      join(workspaceOf(engine).root, 'metrics', 'broken_secret.json'),
      JSON.stringify({
        id: 'broken_secret',
        label: 'Broken Secret',
        model: 'deals',
        sql: `'${SOURCE_SECRET}'`,
      }),
    )

    const listed = await engine.metricList(viewer)
    const bad = listed.unreadable.find((entry) => entry.id === 'broken_secret')
    expect(bad).toBeDefined()
    expect(bad?.problem).not.toContain(SOURCE_SECRET)

    const catalog = await engine.metricCatalog(viewer)
    expect(JSON.stringify(catalog.unreadable)).not.toContain(SOURCE_SECRET)

    const mcpList = await client.callTool({ name: 'list_metrics', arguments: {} })
    const mcpListParsed = JSON.parse(outputOf(mcpList)) as { unreadable?: { id: string; problem: string }[] }
    expect(JSON.stringify(mcpListParsed.unreadable)).not.toContain(SOURCE_SECRET)
    expect(mcpListParsed.unreadable?.find((entry) => entry.id === 'broken_secret')?.problem).toMatch(
      /aggregate/i,
    )

    const mcpCtx = await client.callTool({ name: 'get_workspace_context', arguments: {} })
    expect(outputOf(mcpCtx)).not.toContain(SOURCE_SECRET)
  })

  test('masks appSecrets and apostrophe-bearing source secrets across catalog, get, query, explore, widget-sql, and fails closed when secrets cannot be read', async () => {
    const APP_SECRET = 'sk-ant-APP777'
    const APOSTROPHE_SECRET = "abc'def_999"
    const ESCAPED_APOSTROPHE = APOSTROPHE_SECRET.replaceAll("'", "''")
    const BACKSLASH_APOSTROPHE = APOSTROPHE_SECRET.replaceAll("'", "\\'")

    const secrets = memorySecrets()
    await secrets.set(APP_SECRET_SCOPE, 'anthropicApiKey', APP_SECRET)
    const engine = await openTestEngine({ secrets })
    const root = workspaceOf(engine).root
    await rm(join(root, 'metrics'), { recursive: true, force: true })
    await mkdir(join(root, 'metrics'), { recursive: true })
    await rm(join(root, 'dashboards', 'sales.json'), { force: true })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-10', 'EMEA', true, 100.0),
        (2, date '2026-01-15', 'US',   true, 200.0)
      ) t(id, closed_at, region, is_won, amount)`,
      {
        timeColumn: 'closed_at',
        dimensions: { region: { label: `Region (${APP_SECRET})` } },
      },
    )

    const { spec } = keyApi('right')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: APOSTROPHE_SECRET })

    const savedMetric = await engine.saveMetric(owner, {
      id: 'leaky_meta_rev',
      label: `Revenue (${APP_SECRET})`,
      description: `Tracks deals excluding ${APOSTROPHE_SECRET}`,
      synonyms: [`syn_${APP_SECRET}`, `syn_${APOSTROPHE_SECRET}`],
      category: `Cat ${APP_SECRET}`,
      unit: `u_${APP_SECRET}`,
      model: 'deals',
      sql: `sum(case when region != '${APP_SECRET}' and region != E'${BACKSLASH_APOSTROPHE}' then amount else 0 end)`,
      rows: `region != '${ESCAPED_APOSTROPHE}'`,
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'leaky_cnt',
      label: `Count (${APOSTROPHE_SECRET})`,
      model: 'deals',
      sql: 'count(*)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'leaky_derived_rev',
      label: `Derived (${APP_SECRET})`,
      metrics: { rev: 'leaky_meta_rev', cnt: 'leaky_cnt' },
      sql: 'rev / nullif(cnt, 0)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveDashboard(owner, {
      id: 'leaky_dash',
      title: 'Leaky Dash',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [
        { id: 'w1', title: '', type: 'line', metric: 'leaky_meta_rev' },
        { id: 'w2', title: '', type: 'line', metric: 'leaky_derived_rev' },
      ],
    })

    const assertNoSecrets = (payload: string, context: string) => {
      expect(payload, `${context} leaked APP_SECRET`).not.toContain(APP_SECRET)
      expect(payload, `${context} leaked APOSTROPHE_SECRET`).not.toContain(APOSTROPHE_SECRET)
      expect(payload, `${context} leaked SQL-escaped APOSTROPHE_SECRET`).not.toContain(ESCAPED_APOSTROPHE)
      expect(payload, `${context} leaked E-string APOSTROPHE_SECRET`).not.toContain(BACKSLASH_APOSTROPHE)
    }

    assertNoSecrets(JSON.stringify(savedMetric.result.metric), 'saveMetric result')
    expect(JSON.stringify(savedMetric.result.metric.synonyms)).toContain('***')

    const server = serveTestEngine(engine, 't', anyoneAs(viewer))
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', server.url), token)

    const catalogRes = await fetch(`http://127.0.0.1:${server.port}/api/metrics`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(catalogRes.status).toBe(200)
    const catalogText = await catalogRes.text()
    assertNoSecrets(catalogText, 'GET /api/metrics')
    expect(catalogText).toContain('***')

    const getRes = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(getRes.status).toBe(200)
    const getText = await getRes.text()
    assertNoSecrets(getText, 'GET /api/metrics/:id')
    expect(getText).toContain('***')

    const mcpList = await client.callTool({ name: 'list_metrics', arguments: {} })
    const mcpListText = outputOf(mcpList)
    assertNoSecrets(mcpListText, 'MCP list_metrics')
    expect(mcpListText).toContain('***')

    const mcpCtx = await client.callTool({ name: 'get_workspace_context', arguments: {} })
    assertNoSecrets(outputOf(mcpCtx), 'MCP get_workspace_context')

    const mcpLineage = await client.callTool({
      name: 'get_lineage',
      arguments: { table: 'models.deals' },
    })
    const mcpLineageText = outputOf(mcpLineage)
    assertNoSecrets(mcpLineageText, 'MCP get_lineage')
    expect(mcpLineageText).toContain('leaky_meta_rev')
    expect(mcpLineageText).toContain('***')

    const allLineageRes = await fetch(`http://127.0.0.1:${server.port}/api/lineage`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(allLineageRes.status).toBe(200)
    const allLineageText = await allLineageRes.text()
    assertNoSecrets(allLineageText, 'GET /api/lineage')
    expect(allLineageText).toContain('leaky_meta_rev')

    const queryRes = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filters: { region: APOSTROPHE_SECRET } }),
    })
    expect(queryRes.status).toBe(200)
    const queryText = await queryRes.text()
    assertNoSecrets(queryText, 'POST /api/metrics/:id/query')
    expect(queryText).toContain('***')

    const exploreRes = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev/explore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filters: { region: [APOSTROPHE_SECRET] } }),
    })
    expect(exploreRes.status).toBe(200)
    const exploreText = await exploreRes.text()
    assertNoSecrets(exploreText, 'POST /api/metrics/:id/explore')
    expect(exploreText).toContain('***')

    const derivedExploreRes = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/leaky_dash/explore`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ widgetId: 'w2' }),
      },
    )
    expect(derivedExploreRes.status).toBe(200)
    const derivedExploreText = await derivedExploreRes.text()
    assertNoSecrets(derivedExploreText, 'POST /api/dashboards/:id/explore derived')
    const derivedExploreBody = JSON.parse(derivedExploreText) as {
      rowsLegs: { label: string }[]
      breakdowns: { label: string }[]
    }
    expect(derivedExploreBody.rowsLegs.length).toBeGreaterThan(0)
    expect(derivedExploreBody.rowsLegs[0]?.label).toContain('***')
    expect(derivedExploreBody.breakdowns.length).toBeGreaterThan(0)
    expect(derivedExploreBody.breakdowns[0]?.label).toContain('***')

    const dashRes = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/leaky_dash?region=${encodeURIComponent(APOSTROPHE_SECRET)}`,
      { headers: { authorization: 'Bearer t' } },
    )
    expect(dashRes.status).toBe(200)
    const dashText = await dashRes.text()
    assertNoSecrets(dashText, 'GET /api/dashboards/:id')
    expect(dashText).toContain('***')

    const widgetSqlRes = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/leaky_dash/sql?widget=w1&region=${encodeURIComponent(APOSTROPHE_SECRET)}`,
      { headers: { authorization: 'Bearer t' } },
    )
    expect(widgetSqlRes.status).toBe(200)
    const widgetSqlText = await widgetSqlRes.text()
    assertNoSecrets(widgetSqlText, 'GET /api/dashboards/:id/sql')
    expect(widgetSqlText).toContain('***')

    const sourcesDir = join(root, 'sources')
    await chmod(sourcesDir, 0o000)
    onCleanup(() => chmod(sourcesDir, 0o755))

    const fcCatalog = await fetch(`http://127.0.0.1:${server.port}/api/metrics`, {
      headers: { authorization: 'Bearer t' },
    })
    assertNoSecrets(await fcCatalog.text(), 'fail-closed GET /api/metrics')

    const fcGet = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev`, {
      headers: { authorization: 'Bearer t' },
    })
    assertNoSecrets(await fcGet.text(), 'fail-closed GET /api/metrics/:id')

    const fcMcpList = await client.callTool({ name: 'list_metrics', arguments: {} })
    assertNoSecrets(outputOf(fcMcpList), 'fail-closed MCP list_metrics')

    const fcMcpCtx = await client.callTool({ name: 'get_workspace_context', arguments: {} })
    assertNoSecrets(outputOf(fcMcpCtx), 'fail-closed MCP get_workspace_context')

    const fcQuery = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filters: { region: APOSTROPHE_SECRET } }),
    })
    assertNoSecrets(await fcQuery.text(), 'fail-closed POST /api/metrics/:id/query')

    const fcExplore = await fetch(`http://127.0.0.1:${server.port}/api/metrics/leaky_meta_rev/explore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filters: { region: [APOSTROPHE_SECRET] } }),
    })
    assertNoSecrets(await fcExplore.text(), 'fail-closed POST /api/metrics/:id/explore')
  })

  test('masks saved secrets in resolved metric widget referenceLines[].x across dashboard and explore responses', async () => {
    const SOURCE_SECRET = 'REF_LINE_X_SECRET_42'
    const engine = await engineWithMetricModel()
    const { spec } = keyApi('right')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: SOURCE_SECRET })

    await engine.saveMetric(owner, {
      id: 'clean_rev',
      label: 'Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveDashboard(owner, {
      id: 'ref_x_dash',
      title: 'Ref X Dash',
      blocks: [
        {
          id: 'w1',
          title: 'Revenue',
          type: 'line',
          metric: 'clean_rev',
          referenceLines: [
            { x: `marker-${SOURCE_SECRET}`, label: `label-${SOURCE_SECRET}` },
            { x: 2026, label: 'Year' },
          ],
        },
      ],
    })

    const dash = await engine.dashboard(viewer, 'ref_x_dash')
    const dashLines = dash.widgets[0]?.resolved?.referenceLines
    expect(dashLines).toEqual([
      { x: 'marker-***', label: 'label-***' },
      { x: 2026, label: 'Year' },
    ])
    expect(JSON.stringify(dash.widgets)).not.toContain(SOURCE_SECRET)

    const explored = await engine.explore(viewer, 'ref_x_dash', { widgetId: 'w1' })
    expect(explored.widget.resolved?.referenceLines).toEqual([
      { x: 'marker-***', label: 'label-***' },
      { x: 2026, label: 'Year' },
    ])
    expect(JSON.stringify(explored.widget)).not.toContain(SOURCE_SECRET)
  })
})
