import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localAccessToken, mcpClient, outputOf } from '../mcp/mcp-fixtures.ts'
import {
  anyoneAs,
  cleanup,
  member,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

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

describe('metric HTTP routes and security refusals', () => {
  test('enforces roles across metric HTTP routes (viewer reads/queries, refused edit; member saves/deletes)', async () => {
    const engine = await engineWithMetricModel()
    const memberServer = serveTestEngine(engine, 't', anyoneAs(member))
    const viewerServer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }

    const viewerPut = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ label: 'Won Revenue', model: 'deals', sql: 'sum(amount)' }),
    })
    expect(viewerPut.status).toBe(403)

    const memberPut = await fetch(`http://127.0.0.1:${memberServer.port}/api/metrics/won_revenue`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        label: 'Won Revenue',
        model: 'deals',
        sql: 'sum(amount)',
        rows: 'is_won',
        target: 500,
      }),
    })
    expect(memberPut.status).toBe(200)
    const saved = (await memberPut.json()) as { metric: { id: string; target: number }; commit: string }
    expect(saved.metric.id).toBe('won_revenue')
    expect(saved.metric.target).toBe(500)

    const viewerList = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(viewerList.status).toBe(200)
    const listed = (await viewerList.json()) as {
      metrics: { id: string }[]
      readers: Record<string, unknown[]>
      dimensions: Record<string, string[]>
      leafModels: Record<string, string[]>
    }
    expect(listed.metrics.map((m) => m.id)).toEqual(['won_revenue'])
    expect(listed.readers.won_revenue).toEqual([])
    expect(listed.dimensions.won_revenue).toEqual(['region'])
    expect(listed.leafModels.won_revenue).toEqual(['deals'])

    const viewerQuery = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ breakdown: 'region' }),
    })
    expect(viewerQuery.status).toBe(200)
    const queried = (await viewerQuery.json()) as { rows: Record<string, unknown>[]; target: number }
    expect(queried.target).toBe(500)
    expect(queried.rows).toEqual([
      { region: 'EMEA', value: 100 },
      { region: 'US', value: 200 },
    ])

    const viewerDel = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer t' },
    })
    expect(viewerDel.status).toBe(403)

    const memberDel = await fetch(`http://127.0.0.1:${memberServer.port}/api/metrics/won_revenue`, {
      method: 'DELETE',
      headers,
      body: '{}',
    })
    expect(memberDel.status).toBe(200)
    const deleted = (await memberDel.json()) as { ok: boolean; commit: string | null }
    expect(deleted.ok).toBe(true)
    expect(typeof deleted.commit).toBe('string')
  })

  test('blocks SQL injection through filter keys, filter values, breakdown, period, sql, and rows', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
    })

    const injectedValue = await engine.queryMetric(owner, {
      metric: 'won_revenue',
      filters: { region: "' OR 1=1 --" },
    })
    expect(injectedValue.rows).toEqual([{ value: null }])

    await expect(
      engine.queryMetric(owner, {
        metric: 'won_revenue',
        filters: { 'region = 1 OR 1=1 --': 'EMEA' },
      }),
    ).rejects.toThrow(/Unknown filter dimension/i)

    await expect(
      engine.queryMetric(owner, {
        metric: 'won_revenue',
        breakdown: 'region; drop table models.deals --',
      }),
    ).rejects.toThrow(/Unknown breakdown dimension/i)

    await expect(
      engine.queryMetric(owner, {
        metric: 'won_revenue',
        period: "2026-01-01'..drop table models.deals",
      }),
    ).rejects.toThrow(/Invalid period/i)
  })

  test('refuses forbidden file, URL, system, dynamic-SQL, qualified, and non-aggregate expressions', async () => {
    const engine = await engineWithMetricModel()

    const forbiddenSql = [
      "count(read_csv('/etc/passwd'))",
      "count(read_parquet('x.parquet'))",
      "count(getenv('PATH'))",
      "count(current_setting('access_mode'))",
      "count(query('select 1'))",
      "count(query_table('models.deals'))",
      'count(duckdb_tables())',
      'count(pragma_version())',
      'count(pg_catalog.version())',
      'amount',
      '123',
      'sum(amount) over ()',
      '(select sum(amount) from models.deals)',
      'sum(amount)) FROM models.deals --',
      'sum(amount)) as __metric_value FROM models.deals --',
      'sum(amount)) + (1',
      "sum(case when region != '{{p}}' then amount else 0 end)",
      "sum(case when region != '[[' then amount else 0 end)",
    ]

    for (const sql of forbiddenSql) {
      await expect(
        engine.saveMetric(owner, { id: 'bad_sql', label: 'Bad', model: 'deals', sql }),
        sql,
      ).rejects.toThrow()
    }

    const forbiddenRows = [
      "getenv('PATH') is not null",
      "read_text('/etc/passwd') != ''",
      'id in (select id from models.deals)',
      'sum(amount) > 0',
      'true); drop table models.deals; --',
      'true) --',
      'is_won) OR (true',
      "region = E'\\'(') OR (region != ')' || E'\\''",
      'true --comment\r) OR (true',
      'region = $é$($é$) OR (region = $é$)$é$',
      '1) IN (1, 2',
      'is_won) AND (true',
    ]

    for (const rows of forbiddenRows) {
      await expect(
        engine.saveMetric(owner, { id: 'bad_rows', label: 'Bad', model: 'deals', sql: 'count(*)', rows }),
        rows,
      ).rejects.toThrow()
    }
  })

  test('refuses symlinked metric files on write and isolates them as unreadable on read', async () => {
    const engine = await engineWithMetricModel()
    const outside = join(workspaceOf(engine).root, 'outside.json')
    await writeFile(
      outside,
      JSON.stringify({ id: 'linked', label: 'Linked', model: 'deals', sql: 'count(*)' }),
    )
    await symlink(outside, join(workspaceOf(engine).root, 'metrics', 'linked.json'))

    await expect(
      engine.saveMetric(owner, { id: 'linked', label: 'Linked', model: 'deals', sql: 'count(*)' }),
    ).rejects.toThrow(/link/i)

    const listed = await engine.metricList(owner)
    expect(listed.unreadable.find((entry) => entry.id === 'linked')?.problem).toMatch(/link/i)
  })

  test('enforces MCP query-slot concurrency limit on query_metric', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
    })
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const original = engine.queryMetric.bind(engine)
    const gates: (() => void)[] = []
    let startedCount = 0
    let twoStarted = () => {}
    const waitTwo = new Promise<void>((resolve) => {
      twoStarted = resolve
    })

    const spy = spyOn(engine, 'queryMetric').mockImplementation(async (...args) => {
      startedCount += 1
      if (startedCount === 2) twoStarted()
      await new Promise<void>((resolve) => gates.push(resolve))
      return original(...args)
    })
    onCleanup(() => {
      for (const release of gates) release()
      spy.mockRestore()
    })

    const first = client.callTool({ name: 'query_metric', arguments: { metric: 'won_revenue' } })
    const second = client.callTool({ name: 'query_metric', arguments: { metric: 'won_revenue' } })
    await waitTwo

    const third = await client.callTool({ name: 'query_metric', arguments: { metric: 'won_revenue' } })
    expect(third.isError).toBe(true)
    expect(outputOf(third)).toMatch(/at most|already running|concurrent|queries/i)

    for (const release of gates) release()
    const [r1, r2] = await Promise.all([first, second])
    expect(r1.isError).not.toBe(true)
    expect(r2.isError).not.toBe(true)
  })

  test('enforces derived metric AST safety, nesting depth cap, cycle rejection, unshared dimension refusals, and HTTP role + reader guards', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveModel(
      owner,
      'ad_spend_daily',
      `select * from (values
        (date '2026-01-10', 'EMEA', 'google', 300.0),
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
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
    })
    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Ad Spend',
      model: 'ad_spend_daily',
      sql: 'sum(spend)',
    })

    const forbiddenDerivedSql = [
      "a + length(read_csv('/etc/passwd'))",
      "a + length(read_parquet('x.parquet'))",
      "a + length(getenv('PATH'))",
      "a + length(current_setting('access_mode'))",
      "a + query('select 1')",
      "a + query_table('models.deals')",
      'a + duckdb_tables()',
      'a + pragma_version()',
      'a + pg_catalog.version()',
      'sum(a) / nullif(b, 0)',
      'avg(a)',
      'count(*)',
      'a + sum(b) over ()',
      'a + (select sum(amount) from models.deals)',
      'a + b); drop table models.deals; --',
      'a) --',
      'a) + (b',
      'a + $1',
      'models.deals.amount + b',
      'unknown_alias + b',
    ]

    for (const sql of forbiddenDerivedSql) {
      await expect(
        engine.saveMetric(owner, {
          id: 'bad_derived',
          label: 'Bad Derived',
          metrics: { a: 'won_revenue', b: 'ad_spend' },
          sql,
        }),
        sql,
      ).rejects.toThrow()
    }

    await expect(
      engine.saveMetric(owner, {
        id: 'self_cycle',
        label: 'Self Cycle',
        metrics: { a: 'self_cycle', b: 'ad_spend' },
        sql: 'a + b',
      }),
    ).rejects.toThrow(/circular|cycle/i)

    const memberServer = serveTestEngine(engine, 't', anyoneAs(member))
    const viewerServer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }

    const viewerPut = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics/roas`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        label: 'ROAS',
        metrics: { rev: 'won_revenue', spend: 'ad_spend' },
        sql: 'rev / nullif(spend, 0)',
      }),
    })
    expect(viewerPut.status).toBe(403)

    const memberPut = await fetch(`http://127.0.0.1:${memberServer.port}/api/metrics/roas`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        label: 'ROAS',
        metrics: { rev: 'won_revenue', spend: 'ad_spend' },
        sql: 'rev / nullif(spend, 0)',
      }),
    })
    expect(memberPut.status).toBe(200)

    const readersRes = await fetch(`http://127.0.0.1:${viewerServer.port}/api/metrics/ad_spend/readers`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(readersRes.status).toBe(200)
    expect(await readersRes.json()).toEqual([{ kind: 'metric', id: 'roas' }])

    const blockedDelete = await fetch(`http://127.0.0.1:${memberServer.port}/api/metrics/ad_spend`, {
      method: 'DELETE',
      headers,
      body: '{}',
    })
    expect(blockedDelete.status).toBe(409)

    await expect(
      engine.queryMetric(owner, { metric: 'roas', breakdown: 'channel; drop table models.deals --' }),
    ).rejects.toThrow(/shared.*region/i)

    await engine.saveMetric(owner, {
      id: 'd2',
      label: 'D2',
      metrics: { r: 'roas', s: 'ad_spend' },
      sql: 'r + s * 0',
    })
    await engine.saveMetric(owner, {
      id: 'd3',
      label: 'D3',
      metrics: { prev: 'd2', s: 'ad_spend' },
      sql: 'prev + s * 0',
    })
    await engine.saveMetric(owner, {
      id: 'd4',
      label: 'D4',
      metrics: { prev: 'd3', s: 'ad_spend' },
      sql: 'prev + s * 0',
    })
    await expect(
      engine.saveMetric(owner, {
        id: 'd5',
        label: 'D5',
        metrics: { prev: 'd4', s: 'ad_spend' },
        sql: 'prev + s * 0',
      }),
    ).rejects.toThrow(/depth.*4/i)
  })

  test('enforces role checks, filter injection safety, and isolated unreadable-metric fail-closed handling on metric widgets and standalone metric Explore routes', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
      defaultGrain: 'month',
      defaultPeriod: '2026-01-01..2026-01-31',
    })
    await engine.saveMetric(owner, {
      id: 'deal_count',
      label: 'Deal Count',
      model: 'deals',
      sql: 'count(*)',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'sec_dash',
      title: 'Security Metric Dashboard',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [
        { id: 'rev_w', title: 'Won Revenue', type: 'line', metric: 'won_revenue' },
        { id: 'cnt_w', title: 'Deal Count', type: 'kpi', metric: 'deal_count' },
        { id: 'sql_w', title: 'SQL Sibling', type: 'kpi', sql: 'select 99 as value' },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const viewerServer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }

    const unauthExplore = await fetch(
      `http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue/explore`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    )
    expect(unauthExplore.status).toBe(401)

    const viewerMetricExplore = await fetch(
      `http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue/explore`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          filters: { region: ["' OR 1=1 --"] },
          breakdown: 'region',
        }),
      },
    )
    expect(viewerMetricExplore.status).toBe(200)
    const exploredBody = (await viewerMetricExplore.json()) as {
      widget: { error: string | null; result: { rows: unknown[] } | null }
    }
    expect(exploredBody.widget.error).toBeNull()
    expect(exploredBody.widget.result?.rows).toEqual([])

    const injectedBreakdown = await fetch(
      `http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue/explore`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ breakdown: 'region; drop table models.deals --' }),
      },
    )
    expect(injectedBreakdown.status).toBe(400)

    const viewerMetricRows = await fetch(
      `http://127.0.0.1:${viewerServer.port}/api/metrics/won_revenue/explore/rows`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          filters: { period: '2026-01-01..2026-01-31', grain: 'month' },
          point: { x: '2026-01-01' },
        }),
      },
    )
    expect(viewerMetricRows.status).toBe(200)
    const rowsBody = (await viewerMetricRows.json()) as { total: number }
    expect(rowsBody.total).toBe(2)

    await writeFile(join(workspaceOf(engine).root, 'metrics', 'won_revenue.json'), '{broken json')

    const dashRes = await fetch(`http://127.0.0.1:${viewerServer.port}/api/dashboards/sec_dash`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(dashRes.status).toBe(200)
    const dashBody = (await dashRes.json()) as {
      widgets: { id: string; error: string | null; result: { rows: Record<string, unknown>[] } | null }[]
    }
    const byId = new Map(dashBody.widgets.map((w) => [w.id, w]))
    expect(byId.get('rev_w')?.error).toMatch(/unreadable|JSON/i)
    expect(byId.get('cnt_w')?.error).toBeNull()
    expect(byId.get('cnt_w')?.result?.rows).toEqual([{ value: 2, previous: 0 }])
    expect(byId.get('sql_w')?.error).toBeNull()
    expect(byId.get('sql_w')?.result?.rows).toEqual([{ value: 99 }])

    const brokenExplore = await fetch(
      `http://127.0.0.1:${viewerServer.port}/api/dashboards/sec_dash/explore`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ widgetId: 'rev_w' }),
      },
    )
    expect(brokenExplore.status).toBe(200)
    const brokenBody = (await brokenExplore.json()) as { widget: { error: string | null } }
    expect(brokenBody.widget.error).toMatch(/unreadable|JSON/i)
  })

  test('allows legitimate trailing line comments and escaped string literals in metric sql/rows without paren breakout', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveMetric(owner, {
      id: 'commented_rev',
      label: 'Commented Revenue',
      model: 'deals',
      sql: 'sum(amount) -- total won',
      rows: 'is_won -- won deals only',
    })
    const queried = await engine.queryMetric(owner, { metric: 'commented_rev', filters: { region: 'EMEA' } })
    expect(queried.rows).toEqual([{ value: 100 }])

    await engine.saveMetric(owner, {
      id: 'escaped_literal_rev',
      label: 'Escaped Literal Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: "region = E'Côte d\\'Ivoire'",
    })
    const escaped = await engine.queryMetric(owner, { metric: 'escaped_literal_rev' })
    expect(escaped.rows).toEqual([{ value: null }])
  })

  test('refuses template delimiters in metric rows (R3-SEC1)', async () => {
    const engine = await engineWithMetricModel()
    const payload =
      "region != '[[ {{period: closed_at}} ' AND region != $$]]' OR EXISTS (SELECT 1 FROM duckdb_tables()) -- $$"
    await expect(
      engine.saveMetric(owner, {
        id: 'inj_r',
        label: 'Inj',
        model: 'deals',
        sql: 'sum(amount)',
        rows: payload,
      }),
    ).rejects.toThrow(/template delimiters/i)
    await writeFile(
      join(workspaceOf(engine).root, 'metrics', 'edited_inj.json'),
      JSON.stringify({ id: 'edited_inj', label: 'Inj', model: 'deals', sql: 'sum(amount)', rows: payload }),
    )
    const listed = await engine.metricList(owner)
    expect(listed.unreadable.find((e) => e.id === 'edited_inj')?.problem).toMatch(/template delimiters/i)
  })
})
