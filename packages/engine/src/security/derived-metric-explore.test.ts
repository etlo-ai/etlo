import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NotAMember } from '../auth/principal.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  anyoneAs,
  cleanup,
  openTestEngine,
  owner,
  saveSourceSecrets,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

function caller(port: number) {
  return (path: string, body: unknown, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
}

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error

async function derivedSecurityEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', 'alice', true,  100.0, 'secret-deal'),
      (2, date '2026-01-20', 'US',   'bob',   true,  200.0, 'us-deal')
    ) t(id, closed_at, region, owner, is_won, amount, internal_note)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region' },
        owner: { label: 'Owner' },
      },
    },
  )
  await engine.saveModel(
    owner,
    'ad_spend_daily',
    `select * from (values
      (11, date '2026-01-10', 'EMEA', 'google', 50.0),
      (12, date '2026-01-20', 'US',   'meta',   100.0)
    ) t(spend_id, spend_date, geo_region, channel, spend)`,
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
    rows: 'is_won',
    defaultPeriod: '2026-01-01..2026-01-31',
    defaultGrain: 'month',
  })
  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    defaultPeriod: '2026-01-01..2026-01-31',
    defaultGrain: 'month',
  })
  await engine.saveMetric(owner, {
    id: 'other_metric',
    label: 'Other Metric',
    model: 'deals',
    sql: 'count(*)',
  })
  await engine.saveMetric(owner, {
    id: 'roas',
    label: 'ROAS',
    metrics: { rev: 'won_revenue', spend: 'ad_spend' },
    sql: 'rev / nullif(spend, 0)',
    defaultPeriod: '2026-01-01..2026-01-31',
    defaultGrain: 'month',
  })
  const dashboard: DashboardDef = {
    id: 'mkt',
    title: 'Marketing',
    filters: [
      { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    ],
    blocks: [
      { id: 'roas_line', title: 'ROAS', type: 'line', metric: 'roas' },
      { id: 'rev_only', title: 'Revenue', type: 'line', metric: 'won_revenue' },
      {
        id: 'sql_w',
        title: 'SQL',
        type: 'kpi',
        rows: 'select id from models.deals',
        sql: 'select count(*) as value from rows',
      },
    ],
  }
  expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
  return engine
}

describe('derived metric Explore narrowing and per-leg Rows behind security', () => {
  test('enforces authentication and membership while allowing viewers on dashboard and standalone derived Explore routes', async () => {
    const engine = await derivedSecurityEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const post = caller(asViewer.port!)
    const postNobody = caller(nobody.port!)

    const dashRowsBody = {
      widgetId: 'roas_line',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
    }
    const metricRowsBody = {
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
    }

    expect((await post('/api/dashboards/mkt/explore/rows', dashRowsBody, {})).status).toBe(401)
    expect((await postNobody('/api/dashboards/mkt/explore/rows', dashRowsBody)).status).toBe(403)
    expect((await post('/api/metrics/roas/explore/rows', metricRowsBody, {})).status).toBe(401)
    expect((await postNobody('/api/metrics/roas/explore/rows', metricRowsBody)).status).toBe(403)

    const okDash = await post('/api/dashboards/mkt/explore/rows', dashRowsBody)
    expect(okDash.status).toBe(200)
    expect(((await okDash.json()) as { total: number }).total).toBe(1)

    const okMetric = await post('/api/metrics/roas/explore/rows', metricRowsBody)
    expect(okMetric.status).toBe(200)
    expect(((await okMetric.json()) as { total: number }).total).toBe(1)
  })

  test('refuses non-shared narrowing dimensions, SQL injection in narrowing/leg/point/browse, and unauthorized legs', async () => {
    const engine = await derivedSecurityEngine()
    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    for (const badCol of ['channel', 'owner', 'geo_region', 'internal_note', `region" = 'EMEA' OR 1=1 --`]) {
      const dashExplore = await post('/api/dashboards/mkt/explore', {
        widgetId: 'roas_line',
        narrowings: [{ column: badCol, value: 'EMEA' }],
      })
      expect(dashExplore.status, badCol).toBe(400)
      expect(await errorOf(dashExplore)).toMatch(/shared dimension/i)

      const dashRows = await post('/api/dashboards/mkt/explore/rows', {
        widgetId: 'roas_line',
        narrowings: [{ column: badCol, value: 'EMEA' }],
        point: { x: '2026-01-01 00:00:00' },
        leg: 'ad_spend',
      })
      expect(dashRows.status, badCol).toBe(400)
      expect(await errorOf(dashRows)).toMatch(/shared dimension/i)

      const metricRows = await post('/api/metrics/roas/explore/rows', {
        narrowings: [{ column: badCol, value: 'EMEA' }],
        point: { x: '2026-01-01 00:00:00' },
        leg: 'ad_spend',
      })
      expect(metricRows.status, badCol).toBe(400)
      expect(await errorOf(metricRows)).toMatch(/shared dimension/i)
    }

    for (const badLeg of ['other_metric', '../secrets', "ad_spend'; DROP TABLE models.deals; --", '']) {
      const res = await post('/api/dashboards/mkt/explore/rows', {
        widgetId: 'roas_line',
        point: { x: '2026-01-01 00:00:00' },
        leg: badLeg,
      })
      expect(res.status, badLeg).toBe(400)
      expect(await errorOf(res)).toMatch(/Unknown leg/i)

      const standaloneRes = await post('/api/metrics/roas/explore/rows', {
        point: { x: '2026-01-01 00:00:00' },
        leg: badLeg,
      })
      expect(standaloneRes.status, badLeg).toBe(400)
      expect(await errorOf(standaloneRes)).toMatch(/Unknown leg/i)
    }

    const legOnSql = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'sql_w',
      leg: 'won_revenue',
    })
    expect(legOnSql.status).toBe(400)
    expect(await errorOf(legOnSql)).toMatch(/does not have per-leg rows behind/i)

    const wrongLegOnSingle = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'rev_only',
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
    })
    expect(wrongLegOnSingle.status).toBe(400)
    expect(await errorOf(wrongLegOnSingle)).toMatch(/Unknown leg/i)

    const injectedNarrowingVal = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'roas_line',
      narrowings: [{ column: 'region', value: `EMEA' OR 1=1; DROP TABLE models.deals; --` }],
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
    })
    expect(injectedNarrowingVal.status).toBe(200)
    expect(((await injectedNarrowingVal.json()) as { total: number }).total).toBe(0)

    const injectedPointSeries = await post('/api/metrics/roas/explore/rows', {
      breakdown: 'region',
      point: { x: '2026-01-01 00:00:00', series: `EMEA' OR 1=1 --` },
      leg: 'won_revenue',
    })
    expect(injectedPointSeries.status).toBe(200)
    expect(((await injectedPointSeries.json()) as { total: number }).total).toBe(0)

    const crossLegBrowseSort = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'roas_line',
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
      browse: { sort: [{ column: 'internal_note' }] },
    })
    expect(crossLegBrowseSort.status).toBe(400)
    expect(await errorOf(crossLegBrowseSort)).toContain('Unknown column')

    const stillIntact = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'roas_line',
      point: { x: '2026-01-01 00:00:00' },
      leg: 'won_revenue',
    })
    expect(stillIntact.status).toBe(200)
    expect(((await stillIntact.json()) as { total: number }).total).toBe(2)
  })

  test('fails closed on unreadable leg while keeping unrelated metrics and widgets healthy', async () => {
    const engine = await derivedSecurityEngine()
    await writeFile(join(workspaceOf(engine).root, 'metrics', 'ad_spend.json'), '{not valid json')
    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const brokenExplore = await post('/api/dashboards/mkt/explore', { widgetId: 'roas_line' })
    expect(brokenExplore.status).toBe(200)
    const exploredBody = (await brokenExplore.json()) as { widget: { error: string | null } }
    expect(exploredBody.widget.error).toMatch(/unreadable|JSON/i)

    const brokenDashRows = await post('/api/dashboards/mkt/explore/rows', {
      widgetId: 'roas_line',
      point: { x: '2026-01-01 00:00:00' },
      leg: 'won_revenue',
    })
    expect(brokenDashRows.status).toBe(400)
    expect(await errorOf(brokenDashRows)).toMatch(/unreadable|JSON/i)

    const unreadableExplore = await post('/api/metrics/roas/explore', {})
    expect(unreadableExplore.status).toBe(400)
    expect(await errorOf(unreadableExplore)).toMatch(/unreadable|JSON/i)

    const unreadableRows = await post('/api/metrics/roas/explore/rows', {
      point: { x: '2026-01-01 00:00:00' },
      leg: 'won_revenue',
    })
    expect(unreadableRows.status).toBe(400)
    expect(await errorOf(unreadableRows)).toMatch(/unreadable|JSON/i)

    const healthySibling = await post('/api/metrics/won_revenue/explore/rows', {
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(healthySibling.status).toBe(200)
    expect(((await healthySibling.json()) as { total: number }).total).toBe(2)
  })

  test('masks workspace secrets in derived metric explore sql and widget.metricInfo.compiledSql', async () => {
    const SOURCE_SECRET = 'DERIVED_EXPLORE_SECRET_77'
    const engine = await derivedSecurityEngine()
    const { spec } = keyApi('right')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: SOURCE_SECRET })

    const post = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)
    const res = await post('/api/dashboards/mkt/explore', {
      widgetId: 'roas_line',
      narrowings: [{ column: 'region', value: SOURCE_SECRET }],
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      sql: string
      widget: { metricInfo?: { compiledSql: string } }
    }
    expect(body.sql).not.toContain(SOURCE_SECRET)
    expect(body.sql).toContain('***')
    expect(body.widget.metricInfo?.compiledSql).not.toContain(SOURCE_SECRET)
    expect(body.widget.metricInfo?.compiledSql).toContain('***')
  })
})
