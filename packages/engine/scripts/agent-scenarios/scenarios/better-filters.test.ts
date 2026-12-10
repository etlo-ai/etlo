import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine } from '../../../src/testing/harness.ts'
import { dashboardsOf, metricsOf } from '../outcome-state.ts'
import {
  BETTER_FILTERS_CLOCK,
  crmApi,
  seedClickFilterDashboard,
  seedCrmModelAndMetrics,
  seedCrmSource,
  seedLegacySalesDashboard,
} from './better-filters-fixtures.ts'

afterEach(cleanup)

async function serveApi(api: { fetch: (request: Request, url: URL) => Response | Promise<Response> }) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => api.fetch(request, new URL(request.url)),
  })
  return {
    addresses: { base: `http://127.0.0.1:${server.port}`, other: `http://localhost:${server.port}` },
    stop: () => server.stop(true),
  }
}

describe('better-filters scenario fixtures', () => {
  test('seeds CRM accounts, deals, enriched model, metrics, and legacy/cross-filter dashboards cleanly', async () => {
    const api = await serveApi(crmApi())
    try {
      const e1 = await openTestEngine({ allowPrivateNetwork: true, clock: BETTER_FILTERS_CLOCK })
      await seedCrmSource({ engine: e1, api: api.addresses })
      const dealsCount = await duckdbOf(e1).select('select count(*)::int as n from crm.deals', 1)
      const nullOwners = await duckdbOf(e1).select(
        'select count(*)::int as n from crm.deals where owner is null',
        1,
      )
      expect(dealsCount.rows[0]?.n).toBe(24)
      expect(nullOwners.rows[0]?.n).toBe(7)

      const e2 = await openTestEngine({ allowPrivateNetwork: true, clock: BETTER_FILTERS_CLOCK })
      await seedCrmModelAndMetrics({ engine: e2, api: api.addresses })
      const { metrics } = await metricsOf(e2)
      expect(metrics.find((m) => m.def.id === 'won_revenue')?.allTimeValue).toBe(1105500)
      expect(metrics.find((m) => m.def.id === 'won_deals')?.allTimeValue).toBe(14)

      const e3 = await openTestEngine({ allowPrivateNetwork: true, clock: BETTER_FILTERS_CLOCK })
      await seedLegacySalesDashboard({ engine: e3, api: api.addresses })
      const [legacy] = await dashboardsOf(e3)
      expect(legacy?.id).toBe('sales_legacy')
      expect(legacy?.widgetErrors).toEqual({})

      const e4 = await openTestEngine({ allowPrivateNetwork: true, clock: BETTER_FILTERS_CLOCK })
      await seedClickFilterDashboard({ engine: e4, api: api.addresses })
      const [cross] = await dashboardsOf(e4)
      expect(cross?.id).toBe('sales_overview')
      expect(cross?.widgetErrors).toEqual({})
    } finally {
      await api.stop()
    }
  })
})
