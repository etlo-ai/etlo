import { afterEach, describe, expect, test } from 'bun:test'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { NotAMember } from '../auth/principal.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  anyoneAs,
  cleanup,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const SECRET = 'SUPERSECRETKEY123'

function caller(port: number) {
  return (path: string, body?: unknown, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
}

const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

async function exploreEngine() {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, 'EMEA', 'pro', 'secret-note'),
      (2, timestamp '2026-02-15 10:00:00', 250, 'US', 'starter', 'us-note')
    ) as t(id, created_at, amount, region, plan, internal_note)`,
  )
  const dashboard: DashboardDef = {
    id: 'explore',
    title: 'Explore',
    filters: [
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
      { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
    ],
    blocks: [
      { id: 'intro', type: 'text', markdown: 'Notes' },
      {
        id: 'kpi',
        title: 'Revenue',
        type: 'kpi',
        rows: 'select id, created_at, amount, region from models.orders where {{period: created_at}}',
        sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous',
      },
      {
        id: 'rev',
        title: 'Revenue',
        type: 'bar',
        rows: 'select id, created_at, amount, region, plan from models.orders',
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'region' }, { column: 'plan' }],
        breakdown: 'region',
      },
      {
        id: 'cat',
        title: 'By Region',
        type: 'bar',
        rows: 'select id, amount, region from models.orders',
        sql: 'select region, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'region',
        y: 'revenue',
      },
    ],
  }
  expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
  return engine
}

async function keyedEngine() {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const { spec } = keyApi(SECRET)
  await engine.saveConnector(owner, spec())
  await engine.createSource(owner, {
    id: 'keyed',
    name: 'Keyed',
    connector: 'keyed',
    config: { key: SECRET },
  })
  return engine
}

describe('explore rows-behind route security', () => {
  test('enforces authentication and membership, allows viewers, and refuses unknown dashboards and widgets by name', async () => {
    const engine = await exploreEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const post = caller(asViewer.port!)
    const validBody = { widgetId: 'cat', point: { x: 'EMEA' } }

    expect((await post('/api/dashboards/explore/explore/rows', validBody, {})).status).toBe(401)
    expect((await caller(nobody.port!)('/api/dashboards/explore/explore/rows', validBody)).status).toBe(403)

    const ok = await post('/api/dashboards/explore/explore/rows', validBody)
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { total: number }).total).toBe(1)

    const unknownDash = await post('/api/dashboards/nope/explore/rows', validBody)
    expect(unknownDash.status).toBe(400)
    expect(await errorOf(unknownDash)).toStartWith('Unknown dashboard "nope"')

    const unknownWidget = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'missing',
      point: { x: 'EMEA' },
    })
    expect(unknownWidget.status).toBe(400)
    expect(await errorOf(unknownWidget)).toStartWith('Unknown widget "missing"')

    const textBlock = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'intro',
      point: { x: 'EMEA' },
    })
    expect(textBlock.status).toBe(400)
    expect(await errorOf(textBlock)).toStartWith('Unknown widget "intro"')
  })

  test('refuses unallowlisted breakdown, narrowing, point, and browse columns, and binds all values, for a comparison value too', async () => {
    const engine = await exploreEngine()
    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const badBreakdown = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'rev',
      breakdown: 'internal_note',
      point: { x: '2026-01-01 00:00:00', series: 'secret-note' },
    })
    expect(badBreakdown.status).toBe(400)
    expect(await errorOf(badBreakdown)).toContain('not in breakdowns')

    const injectedBreakdown = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'rev',
      breakdown: 'region" OR 1=1 --',
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
    })
    expect(injectedBreakdown.status).toBe(400)
    expect(await errorOf(injectedBreakdown)).toContain('not in breakdowns')

    const unallowedNarrowingCol = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'rev',
      narrowings: [{ column: 'internal_note', value: 'secret-note' }],
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
    })
    expect(unallowedNarrowingCol.status).toBe(400)
    expect(await errorOf(unallowedNarrowingCol)).toContain('not a column in rows')

    const injectedNarrowingCol = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'rev',
      narrowings: [{ column: `region" = 'EMEA' OR 1=1 --`, value: 'x' }],
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
    })
    expect(injectedNarrowingCol.status).toBe(400)
    expect(await errorOf(injectedNarrowingCol)).toContain('not a column in rows')

    const extraPointKey = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'cat',
      point: { x: 'EMEA', column: 'internal_note' },
    })
    expect(extraPointKey.status).toBe(400)

    const badSort = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'cat',
      point: { x: 'EMEA' },
      browse: { sort: [{ column: 'internal_note' }] },
    })
    expect(badSort.status).toBe(400)
    expect(await errorOf(badSort)).toContain('Unknown column')

    const injectedPointValue = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'cat',
      point: { x: `EMEA' OR 1=1 --` },
    })
    expect(injectedPointValue.status).toBe(200)
    expect(((await injectedPointValue.json()) as { total: number }).total).toBe(0)

    const injectedNarrowingValue = await post('/api/dashboards/explore/explore/rows', {
      widgetId: 'rev',
      narrowings: [{ column: 'plan', value: `pro' OR 1=1; DROP TABLE models.orders; --` }],
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
    })
    expect(injectedNarrowingValue.status).toBe(200)
    expect(((await injectedNarrowingValue.json()) as { total: number }).total).toBe(0)

    const comparisonPoint = (narrowings: { column: string; value: string }[], widgetId = 'kpi') =>
      post('/api/dashboards/explore/explore/rows', {
        widgetId,
        filters: { period: '2026-02-01..2026-02-28' },
        narrowings,
        point: { comparison: true },
      })

    const comparisonRows = await comparisonPoint([{ column: 'region', value: 'EMEA' }])
    expect(comparisonRows.status).toBe(200)
    expect(((await comparisonRows.json()) as { total: number }).total).toBe(1)

    const comparisonUnallowedCol = await comparisonPoint([{ column: 'internal_note', value: 'secret-note' }])
    expect(comparisonUnallowedCol.status).toBe(400)
    expect(await errorOf(comparisonUnallowedCol)).toContain('not a column in rows')

    const comparisonInjectedCol = await comparisonPoint([
      { column: `region" = 'EMEA' OR 1=1 --`, value: 'x' },
    ])
    expect(comparisonInjectedCol.status).toBe(400)
    expect(await errorOf(comparisonInjectedCol)).toContain('not a column in rows')

    const comparisonInjectedValue = await comparisonPoint([
      { column: 'region', value: `EMEA' OR 1=1; DROP TABLE models.orders; --` },
    ])
    expect(comparisonInjectedValue.status).toBe(200)
    expect(((await comparisonInjectedValue.json()) as { total: number }).total).toBe(0)

    const comparisonOnChart = await comparisonPoint([], 'cat')
    expect(comparisonOnChart.status).toBe(400)
    expect(await errorOf(comparisonOnChart)).toContain("only a KPI's comparison value has rows behind")

    const stillIntact = await engine.exploreRows(viewer, 'explore', {
      widgetId: 'cat',
      point: { x: 'EMEA' },
    })
    expect(stillIntact.total).toBe(1)
  })

  test('masks saved secrets quoted by rows or widget SQL errors, and never leaks them when folders are unreadable', async () => {
    const engine = await keyedEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'leaky',
      title: 'Leaky',
      blocks: [
        {
          id: 'bad_rows',
          title: 'Bad Rows',
          type: 'kpi',
          rows: `select '${SECRET}'::integer as value`,
          sql: 'select value from rows',
        },
        {
          id: 'bad_sql',
          title: 'Bad SQL',
          type: 'kpi',
          rows: 'select 1 as id',
          sql: `select '${SECRET}'::integer as value from rows`,
        },
      ],
    })
    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const fromRows = await post('/api/dashboards/leaky/explore/rows', { widgetId: 'bad_rows' })
    expect(fromRows.status).toBe(400)
    const rowsErr = await errorOf(fromRows)
    expect(rowsErr).toContain("Could not convert string '***'")
    expect(rowsErr).not.toContain(SECRET)

    const fromSql = await post('/api/dashboards/leaky/explore/rows', { widgetId: 'bad_sql' })
    expect(fromSql.status).toBe(400)
    const sqlErr = await errorOf(fromSql)
    expect(sqlErr).toContain("Could not convert string '***'")
    expect(sqlErr).not.toContain(SECRET)

    for (const folder of ['sources', 'connectors']) {
      const unreadable = join(workspaceOf(engine).root, folder)
      await chmod(unreadable, 0o000)
      onCleanup(() => chmod(unreadable, 0o755))
      const response = await post('/api/dashboards/leaky/explore/rows', { widgetId: 'bad_rows' })
      expect(response.ok).toBe(false)
      expect((await response.text()).includes(SECRET)).toBe(false)
      await chmod(unreadable, 0o755)
    }
  })

  test('enforces single-model metric narrowing allowlist, secret masking, and time-series comparison rules over HTTP', async () => {
    const engine = await keyedEngine()
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, date '2026-01-10', 100, 'EMEA'),
        (2, date '2026-02-15', 250, 'US')
      ) as t(id, created_at, amount, geo_region)`,
      { timeColumn: 'created_at', dimensions: { region: { label: 'Region', column: 'geo_region' } } },
    )
    await engine.saveMetric(owner, {
      id: 'revenue',
      label: 'Revenue',
      model: 'orders',
      sql: 'sum(amount)',
      defaultPeriod: '2026-02-01..2026-02-28',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'metric_sec',
      title: 'Metric Security',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-02-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [
        { id: 'rev_line', title: 'Revenue', type: 'line', metric: 'revenue' },
        { id: 'rev_kpi', title: 'Revenue KPI', type: 'kpi', metric: 'revenue' },
      ],
    })
    expect(saved.result.saved).toBe(true)
    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const badColExplore = await post('/api/dashboards/metric_sec/explore', {
      widgetId: 'rev_line',
      narrowings: [{ column: `geo_region" = 'EMEA' OR 1=1 --`, value: 'x' }],
    })
    expect(badColExplore.status).toBe(400)
    expect(await errorOf(badColExplore)).toContain('not a column or dimension on model "orders"')

    const badColRows = await post('/api/dashboards/metric_sec/explore/rows', {
      widgetId: 'rev_line',
      narrowings: [{ column: 'nonexistent_col', value: 'x' }],
      point: { x: '2026-02-01 00:00:00' },
    })
    expect(badColRows.status).toBe(400)
    expect(await errorOf(badColRows)).toContain('not a column or dimension on model "orders"')

    const secretExplore = await post('/api/dashboards/metric_sec/explore', {
      widgetId: 'rev_line',
      narrowings: [{ column: 'amount', value: SECRET }],
    })
    expect(secretExplore.status).toBe(200)
    const secretExploreBody = (await secretExplore.json()) as {
      widget: { error: string | null; metricInfo?: { compiledSql: string } }
      sql: string
    }
    expect(secretExploreBody.widget.error).toContain("Could not convert string '***'")
    expect(secretExploreBody.widget.error).not.toContain(SECRET)
    expect(secretExploreBody.sql).not.toContain(SECRET)
    expect(secretExploreBody.widget.metricInfo?.compiledSql ?? '').not.toContain(SECRET)

    const secretRows = await post('/api/dashboards/metric_sec/explore/rows', {
      widgetId: 'rev_line',
      narrowings: [{ column: 'amount', value: SECRET }],
      point: { x: '2026-02-01 00:00:00' },
    })
    expect(secretRows.status).toBe(400)
    const secretRowsErr = await errorOf(secretRows)
    expect(secretRowsErr).toContain("Could not convert string '***'")
    expect(secretRowsErr).not.toContain(SECRET)

    const compRows = await post('/api/dashboards/metric_sec/explore/rows', {
      widgetId: 'rev_line',
      comparison: 'previous',
      point: { x: '2026-02-01 00:00:00', comparison: true },
    })
    expect(compRows.status).toBe(200)
    expect(((await compRows.json()) as { total: number }).total).toBe(1)

    const compWithSeries = await post('/api/dashboards/metric_sec/explore/rows', {
      widgetId: 'rev_line',
      comparison: 'previous',
      point: { x: '2026-02-01 00:00:00', series: 'EMEA', comparison: true },
    })
    expect(compWithSeries.status).toBe(400)
    expect(await errorOf(compWithSeries)).toContain('does not support a breakdown')

    const kpiWithX = await post('/api/dashboards/metric_sec/explore/rows', {
      widgetId: 'rev_kpi',
      point: { x: '2026-02-01 00:00:00' },
    })
    expect(kpiWithX.status).toBe(400)
    expect(await errorOf(kpiWithX)).toContain('it has no time grain')
  })
})
