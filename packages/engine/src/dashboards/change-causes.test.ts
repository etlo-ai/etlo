import { expect, test } from 'bun:test'
import { UTC, type Timezone } from '@etlo/calendar'
import { tableDependencies } from '../db/revisions.ts'
import { runMomentAt } from '../shared/clock.ts'
import type { DashboardDef, DashboardFilter, WidgetDef } from '../shared/types.ts'
import {
  ownershipOf,
  type ModelDefinition,
  type OtherCause,
  type Ownership,
  type SavedByTurn,
} from './change-causes.ts'
import { computeKeyedWidgets } from './dashboards.ts'
import { failedWidget, type WidgetCache } from './widgets.ts'

const readingCache: Pick<WidgetCache, 'runWidget'> = {
  async runWidget({ widget, revisions, moment }) {
    const tables = new Map(
      tableDependencies(widget.sql ?? '', revisions.keys()).map(
        (table) => [table, revisions.get(table)!] as const,
      ),
    )
    const clockBucket = widget.clock === 'hour' ? moment.now.toISOString().slice(0, 13) : null
    return {
      widget: failedWidget(widget, 'not run: only the key is read'),
      reading: { tables, clockBucket, timezone: moment.timezone },
    }
  },
}

interface Side {
  dashboard: DashboardDef
  at: string
  keyedWith: Record<string, number>
  projectRead?: Record<string, number>
  models?: ModelDefinition[]
  timezone?: Timezone
}

async function sideOf(side: Side) {
  const revisions = { all: async () => new Map(Object.entries(side.keyedWith)) }
  const clock = () => runMomentAt(new Date(side.at), side.timezone ?? UTC)
  const [keyed] = await computeKeyedWidgets(readingCache, revisions, clock, side.dashboard)
  return {
    project: {
      revisions: new Map(Object.entries(side.projectRead ?? side.keyedWith)),
      modelDefinitions: side.models ?? [],
    },
    widget: { dashboardId: side.dashboard.id, key: keyed!.key },
  }
}

const nobody: SavedByTurn = { models: new Set(), dashboards: new Set() }
const turnSaved = (dashboards: string[], models: string[] = []): SavedByTurn => ({
  models: new Set(models),
  dashboards: new Set(dashboards),
})

async function ownerOf(before: Side, after: Side, turn: SavedByTurn): Promise<Ownership> {
  return ownershipOf(await sideOf(before), await sideOf(after), turn)
}

const dashboard = (
  sql: string,
  filters: DashboardFilter[] = [],
  extra: Partial<WidgetDef> = {},
): DashboardDef => ({
  id: 'sales',
  title: 'Sales',
  filters,
  blocks: [{ id: 'w', title: 'W', type: 'kpi', sql, ...extra }],
})

const period = (preset: string): DashboardFilter => ({
  id: 'period',
  label: 'Period',
  type: 'date_range',
  default: preset,
})

const NOON = '2026-11-26T12:00:00Z'
const BEFORE_MIDNIGHT = '2026-11-25T23:30:00Z'
const AFTER_MIDNIGHT = '2026-11-26T00:30:00Z'
const JANUARY = '2026-01-01..2026-01-31'

const sync: OtherCause = { kind: 'sync', source: 'shop' }
const clock: OtherCause = { kind: 'clock' }
const others = (...causes: OtherCause[]): Ownership => ({ kind: 'others', causes })
const turns = (...alsoMovedBy: OtherCause[]): Ownership => ({ kind: 'turn', alsoMovedBy })

const visits = dashboard('select count(*) as value from shop.visits')
const synced = (dashboardBefore: DashboardDef, dashboardAfter = dashboardBefore, at = NOON) =>
  [
    { dashboard: dashboardBefore, at, keyedWith: { 'shop.visits': 1 } },
    { dashboard: dashboardAfter, at, keyedWith: { 'shop.visits': 2 } },
  ] as const

const visitCounts: ModelDefinition = {
  name: 'visit_counts',
  sql: 'select count(*) from shop.visits',
  dependencies: ['shop.visits'],
}
const orders: ModelDefinition = { name: 'orders', sql: 'select 1', dependencies: [] }
const bigOrders: ModelDefinition = {
  name: 'big_orders',
  sql: 'select * from models.orders',
  dependencies: ['models.orders'],
}

test('a widget reading a source a sync moved is others’, the sync', async () => {
  const [before, after] = synced(visits)
  expect(await ownerOf(before, after, nobody)).toEqual(others(sync))
})

test('a widget reading a model the turn saved is the turn’s', async () => {
  const read = dashboard('select * from models.orders')
  const owner = await ownerOf(
    { dashboard: read, at: NOON, keyedWith: { 'models.orders': 1 }, models: [orders] },
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'models.orders': 2 },
      models: [{ ...orders, sql: 'select 2' }],
    },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(turns())
})

test('a widget reading the synced source and a model the turn saved is the turn’s, the sync noted', async () => {
  const read = dashboard('select * from models.orders, shop.visits')
  const owner = await ownerOf(
    { dashboard: read, at: NOON, keyedWith: { 'models.orders': 1, 'shop.visits': 1 }, models: [orders] },
    { dashboard: read, at: NOON, keyedWith: { 'models.orders': 2, 'shop.visits': 2 }, models: [orders] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(turns(sync))
})

test('a widget reading a model built on a model the turn saved is the turn’s', async () => {
  const read = dashboard('select * from models.big_orders')
  const owner = await ownerOf(
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'models.orders': 1, 'models.big_orders': 1 },
      models: [orders, bigOrders],
    },
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'models.orders': 2, 'models.big_orders': 2 },
      models: [{ ...orders, sql: 'select 2' }, bigOrders],
    },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(turns())
})

test('a widget reading a model built only on a synced source is others’, the sync', async () => {
  const read = dashboard('select * from models.visit_counts')
  const owner = await ownerOf(
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'shop.visits': 1, 'models.visit_counts': 5 },
      models: [visitCounts],
    },
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'shop.visits': 2, 'models.visit_counts': 6 },
      models: [visitCounts],
    },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget whose clock bucket turned is others’, the clock', async () => {
  const hourly = dashboard('select now() as value', [], { clock: 'hour' })
  const owner = await ownerOf(
    { dashboard: hourly, at: '2026-11-26T11:30:00Z', keyedWith: {} },
    { dashboard: hourly, at: NOON, keyedWith: {} },
    nobody,
  )
  expect(owner).toEqual(others(clock))
})

test('a widget the project timezone moved is others’, the timezone', async () => {
  const owner = await ownerOf(
    { dashboard: visits, at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: visits,
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
      timezone: 'America/New_York' as Timezone,
    },
    nobody,
  )
  expect(owner).toEqual(others({ kind: 'project-timezone' }))
})

test('a widget whose rolling period moves to another day because the project timezone changed is others’, the timezone alone', async () => {
  const rolling = dashboard('select count(*) as value from shop.visits where {{period: d}}', [
    period('last_7_days'),
  ])
  const owner = await ownerOf(
    { dashboard: rolling, at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: rolling,
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
      timezone: 'Pacific/Kiritimati' as Timezone,
    },
    nobody,
  )
  expect(owner).toEqual(others({ kind: 'project-timezone' }))
})

test('a widget in a dashboard someone else saved is others’, their save', async () => {
  const owner = await ownerOf(
    { dashboard: visits, at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: dashboard('select count(*) * 10 as value from shop.visits'),
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['team']),
  )
  expect(owner).toEqual(others({ kind: 'dashboard-saved-elsewhere', dashboard: 'sales' }))
})

test('a widget reading a model someone else saved is others’, their save', async () => {
  const read = dashboard('select * from models.orders')
  const owner = await ownerOf(
    { dashboard: read, at: NOON, keyedWith: { 'models.orders': 1 }, models: [orders] },
    {
      dashboard: read,
      at: NOON,
      keyedWith: { 'models.orders': 2 },
      models: [{ ...orders, sql: 'select 2' }],
    },
    nobody,
  )
  expect(owner).toEqual(others({ kind: 'model-saved-elsewhere', model: 'orders' }))
})

const owners: ModelDefinition = { name: 'owners', sql: 'select 1', dependencies: [] }
const readsOwners = dashboard('select count(*) as value from models.owners')

test('a widget reading a model someone else deleted is others’, their save', async () => {
  const owner = await ownerOf(
    { dashboard: readsOwners, at: NOON, keyedWith: { 'models.owners': 1 }, models: [owners] },
    { dashboard: readsOwners, at: NOON, keyedWith: {}, models: [] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others({ kind: 'model-saved-elsewhere', model: 'owners' }))
})

test('a widget whose table a first sync created is others’, the sync', async () => {
  const owner = await ownerOf(
    { dashboard: visits, at: NOON, keyedWith: {} },
    { dashboard: visits, at: NOON, keyedWith: { 'shop.visits': 1 } },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget the turn makes read an existing source table is the turn’s, no sync noted', async () => {
  const owner = await ownerOf(
    { dashboard: dashboard('select 1 as value'), at: NOON, keyedWith: { 'shop.visits': 1 } },
    { dashboard: visits, at: NOON, keyedWith: { 'shop.visits': 1 } },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})

const rollingSql = 'select count(*) as value from shop.visits where {{period: d}}'

test('a widget whose rolling period crosses midnight is others’, the clock', async () => {
  const rolling = dashboard(rollingSql, [period('last_7_days')])
  const owner = await ownerOf(
    { dashboard: rolling, at: BEFORE_MIDNIGHT, keyedWith: { 'shop.visits': 1 } },
    { dashboard: rolling, at: AFTER_MIDNIGHT, keyedWith: { 'shop.visits': 1 } },
    nobody,
  )
  expect(owner).toEqual(others(clock))
})

test('a widget the turn edits while its rolling period crosses midnight is the turn’s, the clock noted', async () => {
  const owner = await ownerOf(
    {
      dashboard: dashboard(rollingSql, [period('last_7_days')]),
      at: BEFORE_MIDNIGHT,
      keyedWith: { 'shop.visits': 1 },
    },
    {
      dashboard: dashboard(rollingSql.replace('count(*)', 'count(*) * 10'), [period('last_7_days')]),
      at: AFTER_MIDNIGHT,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns(clock))
})

test('a widget whose filter default the turn changes from a rolling to a fixed period is the turn’s, no clock', async () => {
  const owner = await ownerOf(
    {
      dashboard: dashboard(rollingSql, [period('last_7_days')]),
      at: BEFORE_MIDNIGHT,
      keyedWith: { 'shop.visits': 1 },
    },
    {
      dashboard: dashboard(rollingSql, [period(JANUARY)]),
      at: AFTER_MIDNIGHT,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})

test('a widget whose comparison period on a running preset crosses midnight is others’, the clock', async () => {
  const compared = dashboard('select count(*) as value from shop.visits where {{period.previous: d}}', [
    period('this_month'),
  ])
  const owner = await ownerOf(
    { dashboard: compared, at: BEFORE_MIDNIGHT, keyedWith: { 'shop.visits': 1 } },
    { dashboard: compared, at: AFTER_MIDNIGHT, keyedWith: { 'shop.visits': 1 } },
    nobody,
  )
  expect(owner).toEqual(others(clock))
})

test('a widget a sync moves while the rolling period in its dropped optional block crosses midnight is others’, the sync alone', async () => {
  const optional = dashboard(
    "select count(*) as value from shop.visits where true [[AND 'x' = {{tag}} AND {{period: d}}]]",
    [{ id: 'tag', label: 'Tag', type: 'text' }, period('last_7_days')],
  )
  const owner = await ownerOf(
    { dashboard: optional, at: BEFORE_MIDNIGHT, keyedWith: { 'shop.visits': 1 } },
    { dashboard: optional, at: AFTER_MIDNIGHT, keyedWith: { 'shop.visits': 2 } },
    nobody,
  )
  expect(owner).toEqual(others(sync))
})

const regionSql = "select count(*) as value from shop.visits where true [[AND 'eu' = {{region}}]]"

test('a widget a sync moves while the turn edits its filter’s label and options is others’, the sync', async () => {
  const [before, after] = synced(
    dashboard(regionSql, [{ id: 'region', label: 'Region', type: 'select', options: ['eu', 'us'] }]),
    dashboard(regionSql, [{ id: 'region', label: 'Market', type: 'select', options: ['eu', 'us', 'apac'] }]),
  )
  expect(await ownerOf(before, after, turnSaved(['sales']))).toEqual(others(sync))
})

test('a widget a sync moves while the turn reorders its filter’s keys is others’, the sync', async () => {
  const [before, after] = synced(
    dashboard(regionSql, [{ id: 'region', label: 'Region', type: 'select', options: ['eu', 'us'] }]),
    dashboard(regionSql, [{ options: ['eu', 'us'], type: 'select', label: 'Region', id: 'region' }]),
  )
  expect(await ownerOf(before, after, turnSaved(['sales']))).toEqual(others(sync))
})

test('a widget whose period the turn swaps for its comparison while the clock stands still is the turn’s, no clock', async () => {
  const owner = await ownerOf(
    { dashboard: dashboard(rollingSql, [period(JANUARY)]), at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: dashboard(rollingSql.replace('{{period: d}}', '{{period.previous: d}}'), [period(JANUARY)]),
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})

test('a widget whose period someone else swaps for its comparison while the clock stands still is others’, their save alone', async () => {
  const owner = await ownerOf(
    { dashboard: dashboard(rollingSql, [period(JANUARY)]), at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: dashboard(rollingSql.replace('{{period: d}}', '{{period.previous: d}}'), [period(JANUARY)]),
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
    },
    nobody,
  )
  expect(owner).toEqual(others({ kind: 'dashboard-saved-elsewhere', dashboard: 'sales' }))
})

test('a widget the turn adds a second date predicate to while the clock stands still is the turn’s, no clock', async () => {
  const started = 'select count(*) as value from shop.visits where {{period: started}}'
  const owner = await ownerOf(
    { dashboard: dashboard(started, [period(JANUARY)]), at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: dashboard(`${started} AND {{period: ended}}`, [period(JANUARY)]),
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})

test('a widget with two grains whose earlier auto grain moves at midnight is others’, the clock', async () => {
  const grains = dashboard(
    'select count(*) as value from shop.visits group by date_trunc({{auto}}, now()), date_trunc({{fixed}}, now())',
    [
      period('year_to_date'),
      { id: 'auto', label: 'Auto', type: 'grain', default: 'auto', follows: 'period' },
      { id: 'fixed', label: 'Fixed', type: 'grain', default: 'month' },
    ],
  )
  const owner = await ownerOf(
    { dashboard: grains, at: '2026-01-31T12:00:00Z', keyedWith: { 'shop.visits': 1 } },
    { dashboard: grains, at: '2026-02-01T12:00:00Z', keyedWith: { 'shop.visits': 1 } },
    nobody,
  )
  expect(owner).toEqual(others(clock))
})

test('a widget a sync moves while the turn only reorders the filter bar is others’, the sync', async () => {
  const sql = "select count(*) as value from shop.visits where {{period: d}} [[AND 'eu' = {{region}}]]"
  const region: DashboardFilter = { id: 'region', label: 'Region', type: 'text' }
  const [before, after] = synced(
    dashboard(sql, [period(JANUARY), region]),
    dashboard(sql, [region, period(JANUARY)]),
  )
  expect(await ownerOf(before, after, turnSaved(['sales']))).toEqual(others(sync))
})

test('a widget whose auto grain the turn points at another date filter is the turn’s', async () => {
  const sql = 'select count(*) as value from shop.visits group by date_trunc({{grain}}, now())'
  const filters = (follows: string): DashboardFilter[] => [
    period('this_year'),
    { id: 'compare', label: 'Compare', type: 'date_range', default: 'last_7_days' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows },
  ]
  const owner = await ownerOf(
    { dashboard: dashboard(sql, filters('period')), at: NOON, keyedWith: { 'shop.visits': 1 } },
    { dashboard: dashboard(sql, filters('compare')), at: NOON, keyedWith: { 'shop.visits': 1 } },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})

const readsVisitCounts = dashboard('select * from models.visit_counts')
const beforeSync = { 'shop.visits': 1, 'models.visit_counts': 5 }
const afterSync = { 'shop.visits': 2, 'models.visit_counts': 6 }

test('a widget keyed after a sync that landed past the project-wide read is others’, the sync', async () => {
  const owner = await ownerOf(
    { dashboard: readsVisitCounts, at: NOON, keyedWith: beforeSync, models: [visitCounts] },
    {
      dashboard: readsVisitCounts,
      at: NOON,
      keyedWith: afterSync,
      projectRead: beforeSync,
      models: [visitCounts],
    },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget keyed before a sync that landed ahead of the project-wide read is others’, the sync', async () => {
  const owner = await ownerOf(
    {
      dashboard: readsVisitCounts,
      at: NOON,
      keyedWith: beforeSync,
      projectRead: afterSync,
      models: [visitCounts],
    },
    { dashboard: readsVisitCounts, at: NOON, keyedWith: afterSync, models: [visitCounts] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget whose model someone deleted past the project-wide read is others’, their save', async () => {
  const owner = await ownerOf(
    { dashboard: readsOwners, at: NOON, keyedWith: { 'models.owners': 1 }, models: [owners] },
    { dashboard: readsOwners, at: NOON, keyedWith: {}, projectRead: { 'models.owners': 1 }, models: [] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others({ kind: 'model-saved-elsewhere', model: 'owners' }))
})

test('a widget keyed after a sync that landed past the project-wide read but before its model rebuilt is others’, the sync', async () => {
  const synced = { 'shop.visits': 2, 'models.visit_counts': 5 }
  const owner = await ownerOf(
    {
      dashboard: readsVisitCounts,
      at: NOON,
      keyedWith: synced,
      projectRead: beforeSync,
      models: [visitCounts],
    },
    { dashboard: readsVisitCounts, at: NOON, keyedWith: afterSync, models: [visitCounts] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

const keyedAfterSecondSync = {
  dashboard: readsVisitCounts,
  at: NOON,
  keyedWith: { 'shop.visits': 3, 'models.visit_counts': 6 },
  projectRead: beforeSync,
  models: [visitCounts],
}
const rebuiltOnSecondSync = { 'shop.visits': 3, 'models.visit_counts': 7 }

test('a widget keyed after a second sync its model had not yet rebuilt on, the first one’s rebuild landed, is others’, the sync', async () => {
  const owner = await ownerOf(
    keyedAfterSecondSync,
    { dashboard: readsVisitCounts, at: NOON, keyedWith: rebuiltOnSecondSync, models: [visitCounts] },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget whose model the turn saves after a second sync it had not yet rebuilt on is the turn’s, the sync noted', async () => {
  const owner = await ownerOf(
    keyedAfterSecondSync,
    {
      dashboard: readsVisitCounts,
      at: NOON,
      keyedWith: rebuiltOnSecondSync,
      models: [{ ...visitCounts, sql: 'select count(*) + 0 from shop.visits' }],
    },
    turnSaved([], ['visit_counts']),
  )
  expect(owner).toEqual(turns(sync))
})

const daily: ModelDefinition = {
  name: 'daily',
  sql: 'select * from models.visit_counts',
  dependencies: ['models.visit_counts'],
}
const readsDaily = dashboard('select * from models.daily')
const opened = { 'shop.visits': 1, 'models.visit_counts': 5, 'models.daily': 8 }

test('a widget keyed after a sync rebuilt the model under its model, which itself rebuilt later, is others’, the sync', async () => {
  const owner = await ownerOf(
    {
      dashboard: readsDaily,
      at: NOON,
      keyedWith: { 'shop.visits': 2, 'models.visit_counts': 6, 'models.daily': 8 },
      projectRead: opened,
      models: [visitCounts, daily],
    },
    {
      dashboard: readsDaily,
      at: NOON,
      keyedWith: { 'shop.visits': 2, 'models.visit_counts': 6, 'models.daily': 9 },
      models: [visitCounts, daily],
    },
    turnSaved([], ['orders']),
  )
  expect(owner).toEqual(others(sync))
})

test('a widget a sync moves while the turn adds a date filter its fixed grain never follows is others’, the sync', async () => {
  const sql = 'select count(*) as value from shop.visits group by date_trunc({{grain}}, now())'
  const grain: DashboardFilter = { id: 'grain', label: 'Grain', type: 'grain', default: 'month' }
  const [before, after] = synced(dashboard(sql, [grain]), dashboard(sql, [period(JANUARY), grain]))
  expect(await ownerOf(before, after, turnSaved(['sales']))).toEqual(others(sync))
})

test('a widget the turn adds a comparison to beside its period while the clock stands still is the turn’s, no clock', async () => {
  const owner = await ownerOf(
    { dashboard: dashboard(rollingSql, [period(JANUARY)]), at: NOON, keyedWith: { 'shop.visits': 1 } },
    {
      dashboard: dashboard(`${rollingSql} AND {{period.previous: d}}`, [period(JANUARY)]),
      at: NOON,
      keyedWith: { 'shop.visits': 1 },
    },
    turnSaved(['sales']),
  )
  expect(owner).toEqual(turns())
})
