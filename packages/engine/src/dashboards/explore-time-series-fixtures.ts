import { expect } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { openTestEngine, owner } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
]

export async function timeSeriesEngine(todayIso = '2026-03-15T12:00:00Z') {
  const engine = await openTestEngine({ clock: () => new Date(todayIso) })
  await engine.saveModel(
    owner,
    'sales',
    `select * from (values
      (timestamp '2025-03-01 10:00:00', 50, 'EMEA'),
      (timestamp '2025-03-03 10:00:00', 70, 'US'),
      (timestamp '2025-03-10 10:00:00', 90, 'EMEA'),
      (timestamp '2025-10-05 10:00:00', 100, 'EMEA'),
      (timestamp '2025-11-05 10:00:00', 200, 'EMEA'),
      (timestamp '2025-12-05 10:00:00', 300, 'EMEA'),
      (timestamp '2026-01-10 10:00:00', 120, 'EMEA'),
      (timestamp '2026-02-01 10:00:00', 10, 'EMEA'),
      (timestamp '2026-02-02 10:00:00', 20, 'US'),
      (timestamp '2026-02-03 10:00:00', 30, 'EMEA'),
      (timestamp '2026-02-04 10:00:00', 40, 'EMEA'),
      (timestamp '2026-02-10 10:00:00', 50, 'EMEA'),
      (timestamp '2026-02-20 10:00:00', 80, 'EMEA'),
      (timestamp '2026-02-23 10:00:00', 10, 'EMEA'),
      (timestamp '2026-02-24 10:00:00', 20, 'EMEA'),
      (timestamp '2026-02-25 10:00:00', 30, 'EMEA'),
      (timestamp '2026-02-26 10:00:00', 40, 'EMEA'),
      (timestamp '2026-02-27 10:00:00', 50, 'EMEA'),
      (timestamp '2026-02-28 10:00:00', 60, 'EMEA'),
      (timestamp '2026-03-01 10:00:00', 70, 'EMEA'),
      (timestamp '2026-03-02 10:00:00', 80, 'US'),
      (timestamp '2026-03-04 10:00:00', 100, 'EMEA'),
      (timestamp '2026-03-10 10:00:00', 200, 'EMEA'),
      (timestamp '2026-03-15 10:00:00', 300, 'EMEA'),
      (timestamp '2026-10-05 10:00:00', 400, 'EMEA'),
      (timestamp '2026-10-31 10:00:00', 50, 'EMEA'),
      (timestamp '2026-11-05 10:00:00', 500, 'EMEA')
    ) as t(created_at, amount, region)`,
  )
  const dashboard: DashboardDef = {
    id: 'metrics',
    title: 'Metrics',
    filters: FILTERS,
    blocks: [
      w('rev_standalone', 'line', {
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sales where {{period: created_at}} [[and region in {{region}}]] group by 1 order by 1',
        x: 'bucket',
        y: 'revenue',
      }),
      w('rev_rows', 'bar', {
        rows: 'select created_at, amount, region from models.sales where {{period: created_at}} [[and region in {{region}}]]',
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as bd, sum(amount) as revenue from rows group by all order by 1, 2',
        x: 'bucket',
        y: 'revenue',
        series: 'bd',
        breakdowns: [{ column: 'region' }],
      }),
      w('rate_pct', 'line', {
        sql: 'select {{grain: created_at}} as bucket, avg(amount) / 1000.0 as rate from models.sales where {{period: created_at}} group by 1 order by 1',
        x: 'bucket',
        y: 'rate',
        format: 'percent',
      }),
      w('col_pct', 'line', {
        sql: 'select {{grain: created_at}} as bucket, avg(amount) / 1000.0 as rate from models.sales where {{period: created_at}} group by 1 order by 1',
        x: 'bucket',
        y: 'rate',
        columns: { rate: { format: 'percent' } },
      }),
      w('multi_y', 'line', {
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as a, count(*) as b from models.sales where {{period: created_at}} group by 1 order by 1',
        x: 'bucket',
        y: ['a', 'b'],
      }),
      w('already_compared', 'line', {
        sql: `select {{grain: created_at}} as bucket,
          sum(case when {{period: created_at}} then amount else 0 end) as cur,
          sum(case when {{period.previous: created_at}} then amount else 0 end) as prev
          from models.sales group by 1 order by 1`,
        x: 'bucket',
        y: 'cur',
      }),
      w('complete_only', 'line', {
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sales where {{period: created_at}} group by 1 order by 1',
        x: 'bucket',
        y: 'revenue',
        completePeriodsOnly: true,
      }),
      w('kpi_total', 'kpi', {
        sql: 'select sum(amount) as value from models.sales where {{period: created_at}}',
      }),
    ],
  }
  expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
  return engine
}
