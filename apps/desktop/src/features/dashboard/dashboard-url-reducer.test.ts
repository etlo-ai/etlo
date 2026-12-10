import { describe, expect, test } from 'bun:test'
import {
  createDashboardUrlActions,
  dashboardUrlReducer,
  readEditMode,
  startDashboardUrl,
  urlWithDashboardState,
  urlWithoutDashboard,
  type DashboardUrlEffect,
  type DashboardUrlEvent,
  type DashboardUrlState,
} from '~/features/dashboard/dashboard-url-reducer'
import { createEffectStore } from '~/lib/effect-store'

function run(
  events: DashboardUrlEvent[],
  initial: DashboardUrlState = { id: 'sales', filters: {}, editing: false },
) {
  const effects: DashboardUrlEffect[] = []
  const state = events.reduce<DashboardUrlState>(
    (current, event) => dashboardUrlReducer(current, event, (effect) => void effects.push(effect)),
    initial,
  )
  return { state, effects }
}

describe('URL helpers', () => {
  test("a dashboard's URL leaves out what an explore view of a widget that is gone had written", () => {
    const stale = 'http://localhost/?dashboard=sales&widget=gone&explore.breakdown=%22plan%22&other=1'
    const url = urlWithDashboardState(stale, 'sales', {}, false)

    expect([...url.searchParams.keys()].sort()).toEqual(['dashboard', 'other'])
  })

  test('readEditMode detects the edit search parameter', () => {
    expect(readEditMode('?dashboard=sales')).toBe(false)
    expect(readEditMode('?dashboard=sales&edit')).toBe(true)
  })

  test('urlWithDashboardState writes dashboard, filters, and edit mode and removes defaults', () => {
    const withFilters = urlWithDashboardState('http://localhost/?other=1', 'sales', { region: 'us' }, true)
    expect(withFilters.searchParams.get('dashboard')).toBe('sales')
    expect(withFilters.searchParams.get('filters.sales')).toBe('{"region":"us"}')
    expect(withFilters.searchParams.has('edit')).toBe(true)
    expect(withFilters.searchParams.get('other')).toBe('1')

    const cleared = urlWithDashboardState(withFilters.href, 'sales', {}, false)
    expect(cleared.searchParams.get('dashboard')).toBe('sales')
    expect(cleared.searchParams.has('filters.sales')).toBe(false)
    expect(cleared.searchParams.has('edit')).toBe(false)
  })

  test('urlWithoutDashboard clears dashboard and edit while preserving stored filters', () => {
    const url = urlWithoutDashboard('http://localhost/?dashboard=sales&edit=&filters.sales=%7B%22a%22%3A1%7D')
    expect(url.searchParams.has('dashboard')).toBe(false)
    expect(url.searchParams.has('edit')).toBe(false)
    expect(url.searchParams.get('filters.sales')).toBe('{"a":1}')
  })
})

describe('dashboardUrlReducer', () => {
  test('startDashboardUrl watches the URL for the dashboard id', () => {
    const effects: DashboardUrlEffect[] = []
    const state = startDashboardUrl('sales', { region: 'eu' }, true, (effect) => void effects.push(effect))
    expect(state).toEqual({ id: 'sales', filters: { region: 'eu' }, editing: true })
    expect(effects).toEqual([{ type: 'watch-url', id: 'sales' }])
  })

  test('replacing, applying, and clearing filters replaces the current history entry', () => {
    const applied = run([
      { type: 'filter-applied', filterId: 'region', value: 'us' },
      { type: 'filter-applied', filterId: 'stage', value: ['won'] },
    ])
    expect(applied.state.filters).toEqual({ region: 'us', stage: ['won'] })
    expect(applied.effects).toEqual([
      { type: 'replace-url', id: 'sales', filters: { region: 'us' }, editing: false },
      { type: 'replace-url', id: 'sales', filters: { region: 'us', stage: ['won'] }, editing: false },
    ])

    const cleared = run([{ type: 'filter-cleared', filterId: 'region' }], applied.state)
    expect(cleared.state.filters).toEqual({ stage: ['won'] })
    expect(cleared.effects).toEqual([
      { type: 'replace-url', id: 'sales', filters: { stage: ['won'] }, editing: false },
    ])

    expect(run([{ type: 'filter-cleared', filterId: 'missing' }], cleared.state)).toEqual({
      state: cleared.state,
      effects: [],
    })

    const replaced = run([{ type: 'filters-replaced', filters: {} }], cleared.state)
    expect(replaced.state.filters).toEqual({})
    expect(replaced.effects).toEqual([{ type: 'replace-url', id: 'sales', filters: {}, editing: false }])
  })

  test('drilling merges filter values and pushes a new history entry', () => {
    const drilled = run(
      [{ type: 'filters-drilled', values: { period: '2026-01-01..2026-01-31', grain: 'day' } }],
      { id: 'sales', filters: { region: 'us' }, editing: false },
    )
    expect(drilled.state.filters).toEqual({
      region: 'us',
      period: '2026-01-01..2026-01-31',
      grain: 'day',
    })
    expect(drilled.effects).toEqual([
      {
        type: 'push-url',
        id: 'sales',
        filters: { region: 'us', period: '2026-01-01..2026-01-31', grain: 'day' },
        editing: false,
      },
    ])
  })

  test('popstate restores filters without rewriting history', () => {
    const popped = run([{ type: 'url-popped', filters: { region: 'apac' } }])
    expect(popped.state.filters).toEqual({ region: 'apac' })
    expect(popped.effects).toEqual([])
  })

  test('toggling edit mode updates state and replaces URL only when changed', () => {
    const unchanged = run([{ type: 'edit-mode-changed', editing: false }])
    expect(unchanged.effects).toEqual([])

    const opened = run([{ type: 'edit-mode-changed', editing: true }])
    expect(opened.state.editing).toBe(true)
    expect(opened.effects).toEqual([{ type: 'replace-url', id: 'sales', filters: {}, editing: true }])
  })
})

describe('createDashboardUrlActions', () => {
  test('filterStateStore notifies subscribers only when filters change and ignores edit mode toggles', () => {
    const store = createEffectStore(dashboardUrlReducer, (exec) =>
      startDashboardUrl('sales', {}, false, exec),
    )
    const actions = createDashboardUrlActions(store)
    let notifications = 0
    const stop = actions.filterStateStore.subscribe(() => {
      notifications += 1
    })

    expect(actions.filterStateStore.getSnapshot()).toEqual({})

    actions.setEditMode(true)
    expect(store.getSnapshot().editing).toBe(true)
    expect(notifications).toBe(0)

    actions.applyFilter({ id: 'region', label: 'Region', type: 'select' }, 'US')
    expect(actions.filterStateStore.getSnapshot()).toEqual({ region: 'US' })
    expect(notifications).toBe(1)

    actions.applyFilter({ id: 'stage', label: 'Stage', type: 'select', multiple: true }, 'won')
    expect(actions.filterStateStore.getSnapshot()).toEqual({ region: 'US', stage: ['won'] })
    expect(notifications).toBe(2)

    actions.clearFilter('region')
    expect(actions.filterStateStore.getSnapshot()).toEqual({ stage: ['won'] })
    expect(notifications).toBe(3)

    actions.drillInto({ period: '2026-01-01..2026-01-31' })
    expect(actions.filterStateStore.getSnapshot()).toEqual({
      stage: ['won'],
      period: '2026-01-01..2026-01-31',
    })
    expect(notifications).toBe(4)

    stop()
    actions.replaceFilters({})
    expect(actions.filterStateStore.getSnapshot()).toEqual({})
    expect(notifications).toBe(4)
  })

  test('applyFilter resets active Exclude mode back to Include and encodes (none) as [null] for both single and multi select', () => {
    const store = createEffectStore(dashboardUrlReducer, (exec) =>
      startDashboardUrl(
        'sales',
        { region: { exclude: ['Test'] }, stage: { exclude: ['lost'] } },
        false,
        exec,
      ),
    )
    const actions = createDashboardUrlActions(store)
    const singleRegion = { id: 'region', label: 'Region', type: 'select' as const }
    const multiStage = { id: 'stage', label: 'Stage', type: 'select' as const, multiple: true }

    actions.applyFilter(singleRegion, 'EMEA')
    expect(actions.filterStateStore.getSnapshot().region).toBe('EMEA')

    actions.applyFilter(singleRegion, null)
    expect(actions.filterStateStore.getSnapshot().region).toEqual([null])

    actions.applyFilter(multiStage, 'won')
    expect(actions.filterStateStore.getSnapshot().stage).toEqual(['won'])

    actions.applyFilter(multiStage, null)
    expect(actions.filterStateStore.getSnapshot().stage).toEqual([null])
  })

  test('serializes and round-trips structured text and number operator values in URL', () => {
    const filters = {
      deal: { op: 'contains' as const, value: 'acme' },
      amount: { op: 'between' as const, min: 100, max: 500 },
      notes: { op: 'is_empty' as const },
    }
    const url = urlWithDashboardState('http://localhost/?dashboard=sales', 'sales', filters, false)
    const raw = url.searchParams.get('filters.sales')
    expect(raw ? JSON.parse(raw) : null).toEqual(filters)
  })
})
