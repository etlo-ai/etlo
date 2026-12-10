import { afterEach, expect, test } from 'bun:test'
import type { DashboardStreamFrame } from '../engine-dashboard-stream.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  anyoneAs,
  cleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const ROWS = 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}}'

const DASHBOARD: DashboardDef = {
  id: 'sales',
  title: 'Sales',
  filters: [
    { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  ],
  blocks: [
    w('by_plan', 'bar', {
      rows: ROWS,
      sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1, 2',
      x: 'bucket',
      y: 'revenue',
      series: 'split',
      breakdowns: [{ column: 'plan' }, { column: 'region' }],
      breakdown: 'plan',
    }),
    w('by_region', 'bar', {
      sql: 'select region, sum(amount) as revenue from models.orders group by 1 order by 1',
      x: 'region',
      y: 'revenue',
    }),
    w('total', 'kpi', { rows: ROWS, sql: 'select sum(amount) as value from rows' }),
    w('listed', 'table', { rows: ROWS, sql: 'select plan, sum(amount) as revenue from rows group by 1' }),
  ],
}

test("a dashboard's widget says whether its points have rows behind", async () => {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, 'pro', 'EMEA'),
      (2, timestamp '2026-02-20 10:00:00', 200, 'starter', 'US')
    ) as t(id, created_at, amount, plan, region)`,
  )
  expect((await engine.saveDashboard(owner, DASHBOARD)).result.saved).toBe(true)

  const read = await engine.dashboard(viewer, 'sales')

  expect(Object.fromEntries(read.widgets.map((widget) => [widget.id, widget.rowsBehind]))).toEqual({
    by_plan: true,
    by_region: false,
    total: true,
    listed: false,
  })
})

async function streamRowsBehind(
  port: number,
  dashboardId: string,
): Promise<Record<string, boolean | undefined>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/dashboards/${dashboardId}/stream`, {
    headers: { authorization: 'Bearer t' },
  })
  expect(response.status).toBe(200)
  const frames = (await response.text())
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as DashboardStreamFrame)
  const flags: Record<string, boolean | undefined> = {}
  for (const frame of frames) {
    if (frame.type === 'meta') {
      for (const widget of frame.widgets) flags[widget.id] = widget.rowsBehind
    } else if (frame.type === 'widget') {
      flags[frame.widget.id] = frame.widget.rowsBehind
    }
  }
  return flags
}

test('dashboard reads and stream refuse rowsBehind for 1-row grain KPIs missing grainColumn and charts missing x', async () => {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'two_months',
    `select * from (values
      (1, timestamp '2026-02-10 10:00:00', 200),
      (2, timestamp '2026-03-05 10:00:00', 400)
    ) as t(id, created_at, amount)`,
  )
  await workspaceOf(engine).saveDashboard({
    id: 'rows_behind_align',
    title: 'Rows Behind Align',
    filters: [
      { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
    ],
    blocks: [
      w('kpi_complete', 'kpi', {
        rows: 'select id, created_at, amount from models.two_months where {{period: created_at}}',
        completePeriodsOnly: true,
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
      }),
      w('kpi_missing_grain', 'kpi', {
        rows: 'select id, amount from models.two_months',
        completePeriodsOnly: true,
        sql: 'select {{grain: m.created_at}} as bucket, sum(r.amount) as value from rows r join models.two_months m on m.id = r.id group by 1 order by 1',
      }),
      w('chart_no_x', 'line', {
        rows: 'select id, created_at, amount from models.two_months',
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as total from rows group by 1 order by 1',
        y: 'total',
      }),
    ],
  })

  const expected = {
    kpi_complete: true,
    kpi_missing_grain: false,
    chart_no_x: false,
  }
  const server = serveTestEngine(engine, 't', anyoneAs(viewer))

  expect(await streamRowsBehind(server.port!, 'rows_behind_align')).toEqual(expected)
  expect(await streamRowsBehind(server.port!, 'rows_behind_align')).toEqual(expected)

  const read = await engine.dashboard(viewer, 'rows_behind_align')
  expect(Object.fromEntries(read.widgets.map((widget) => [widget.id, widget.rowsBehind]))).toEqual(expected)
})

test('cached rowsBehind schema invalidates immediately when an upstream model changes columns', async () => {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'items',
    "select 1 as id, timestamp '2026-01-10 10:00:00' as created_at, 100 as amount, 'pro' as plan",
  )
  await workspaceOf(engine).saveDashboard({
    id: 'items_dash',
    title: 'Items',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
    blocks: [
      w('by_plan', 'bar', {
        rows: 'select * from models.items where {{period: created_at}}',
        sql: 'select plan, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'plan',
        y: 'revenue',
      }),
    ],
  })

  expect((await engine.dashboard(viewer, 'items_dash')).widgets[0]!.rowsBehind).toBe(true)
  expect((await engine.dashboard(viewer, 'items_dash')).widgets[0]!.rowsBehind).toBe(true)

  await engine.saveModel(
    owner,
    'items',
    "select 1 as id, timestamp '2026-01-10 10:00:00' as created_at, 100 as amount, 'pro' as tier",
  )
  await workspaceOf(engine).saveDashboard({
    id: 'items_dash',
    title: 'Items',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
    blocks: [
      w('by_plan', 'bar', {
        rows: 'select * from models.items where {{period: created_at}}',
        sql: 'select tier as plan, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'plan',
        y: 'revenue',
      }),
    ],
  })

  expect((await engine.dashboard(viewer, 'items_dash')).widgets[0]!.rowsBehind).toBe(false)
})

test('recreating a deleted model at revision 1 invalidates cached rowsBehind schema', async () => {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'items',
    "select 1 as id, timestamp '2026-01-10 10:00:00' as created_at, 100 as amount, 'pro' as plan",
  )
  const dashWithPlan = (): DashboardDef => ({
    id: 'recreate_dash',
    title: 'Recreate',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
    blocks: [
      w('by_plan', 'bar', {
        rows: 'select * from models.items where {{period: created_at}}',
        sql: 'select plan, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'plan',
        y: 'revenue',
      }),
    ],
  })
  await workspaceOf(engine).saveDashboard(dashWithPlan())
  expect((await engine.dashboard(viewer, 'recreate_dash')).widgets[0]!.rowsBehind).toBe(true)

  await workspaceOf(engine).deleteDashboard('recreate_dash')
  await engine.deleteModel(owner, 'items')
  await engine.saveModel(
    owner,
    'items',
    "select 1 as id, timestamp '2026-01-10 10:00:00' as created_at, 100 as amount, 'pro' as tier",
  )
  await workspaceOf(engine).saveDashboard({
    id: 'recreate_dash',
    title: 'Recreate',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
    blocks: [
      w('by_plan', 'bar', {
        rows: 'select * from models.items where {{period: created_at}}',
        sql: 'select tier as plan, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'plan',
        y: 'revenue',
      }),
    ],
  })

  expect((await engine.dashboard(viewer, 'recreate_dash')).widgets[0]!.rowsBehind).toBe(false)
})

test('quoted dynamic query_table in rows is never cached across filter switches', async () => {
  const engine = await openTestEngine()
  await engine.saveModel(owner, 'with_plan', "select 1 as id, 100 as amount, 'pro' as plan")
  await engine.saveModel(owner, 'with_tier', "select 1 as id, 100 as amount, 'pro' as tier")
  await workspaceOf(engine).saveDashboard({
    id: 'dyn_rows',
    title: 'Dynamic',
    filters: [
      {
        id: 'source',
        label: 'Source',
        type: 'select',
        default: 'models.with_plan',
        options: ['models.with_plan', 'models.with_tier'],
      },
    ],
    blocks: [
      w('by_plan', 'bar', {
        rows: 'select * from "query_table"({{source}})',
        sql: 'select 1 as plan, sum(amount) as revenue from rows group by 1',
        x: 'plan',
        y: 'revenue',
      }),
    ],
  })

  expect(
    (await engine.dashboard(viewer, 'dyn_rows', { source: 'models.with_plan' })).widgets[0]!.rowsBehind,
  ).toBe(true)
  expect(
    (await engine.dashboard(viewer, 'dyn_rows', { source: 'models.with_tier' })).widgets[0]!.rowsBehind,
  ).toBe(false)
})
