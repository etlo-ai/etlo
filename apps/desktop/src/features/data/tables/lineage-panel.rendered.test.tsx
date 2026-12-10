import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LineageResult, Overview } from '~/lib/engine'
import { projectAround } from '~/features/data/tables/lineage-fixtures'
import type { LineageTarget } from '~/features/data/tables/lineage-panel-model'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { LineagePanel } = await import('~/features/data/tables/lineage-panel')
const { highlighters } = await import('~/lib/highlighter')

function sqlHighlighterLoaded() {
  return new Promise<void>((resolve) => {
    const settle = () => {
      if (highlighters.read('sql') === undefined) return
      stopHearing()
      resolve()
    }
    const stopHearing = highlighters.subscribe(settle)
    highlighters.ask('sql')
    settle()
  })
}

beforeAll(sqlHighlighterLoaded)
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const dealRevenueLineage: LineageResult = {
  target: { table: 'models.deal_revenue', tableKind: 'model', column: 'net_amount' },
  expression: 'coalesce(sum(d.amount), 0) as net_amount',
  partial: false,
  partialNodes: [],
  upstream: {
    tables: [
      { table: 'hubspot.deals', tableKind: 'source', direct: true, partial: false },
      { table: 'hubspot.companies', tableKind: 'source', direct: true, partial: false },
    ],
    projection: [{ table: 'hubspot.deals', tableKind: 'source', column: 'amount', direct: true }],
    filters: [
      {
        table: 'hubspot.deals',
        tableKind: 'source',
        column: '_deleted',
        clauses: ['where'],
        direct: true,
      },
      {
        table: 'hubspot.companies',
        tableKind: 'source',
        column: 'id',
        clauses: ['join'],
        direct: true,
      },
    ],
  },
  downstream: {
    models: [
      {
        table: 'models.monthly_revenue',
        model: 'monthly_revenue',
        column: 'total_revenue',
        via: 'projection',
        clauses: [],
        direct: true,
        partial: false,
      },
    ],
    metrics: [],
    widgets: [
      {
        dashboardId: 'sales',
        dashboardTitle: 'Sales Overview',
        widgetId: 'rev-kpi',
        widgetTitle: 'Total Revenue',
        column: 'value',
        via: 'projection',
        clauses: [],
        partial: false,
      },
    ],
    liveValues: [
      {
        dashboardId: 'sales',
        dashboardTitle: 'Sales Overview',
        blockId: 'summary-text',
        widgetId: 'rev-kpi',
        widgetTitle: 'Total Revenue',
        column: 'value',
        liveValue: '{{rev-kpi.value}}',
        via: 'projection',
      },
    ],
  },
  columns: [],
}

function renderPanel(options: {
  table: string
  column: string | null
  lineage: LineageResult
  gridColumns?: { name: string }[]
  overview?: Overview
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.lineage.project, projectAround(options.lineage))
  queryClient.setQueryData(queryKeys.lineage.of(options.table, options.column ?? undefined), options.lineage)
  if (options.overview) queryClient.setQueryData(queryKeys.overview, options.overview)
  const navigated: LineageTarget[] = []
  const selectedColumns: (string | null)[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <LineagePanel
          table={options.table}
          column={options.column}
          gridColumns={options.gridColumns}
          onSelectColumn={(col) => selectedColumns.push(col)}
          onNavigate={(target) => navigated.push(target)}
        />
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
  })
  const buttons = () => [...container.querySelectorAll('button')]
  const findButton = (text: string) => buttons().find((candidate) => candidate.textContent?.includes(text))
  return {
    container,
    text: () => container.textContent ?? '',
    click: (text: string) => {
      const target = findButton(text)
      expect(target).toBeDefined()
      act(() => target!.click())
    },
    navigated,
    selectedColumns,
  }
}

test('renders upstream projection, filter/join clauses, SQL expression, and downstream models, widgets, and live values', () => {
  const view = renderPanel({
    table: 'models.deal_revenue',
    column: 'net_amount',
    lineage: dealRevenueLineage,
    gridColumns: [{ name: 'id' }, { name: 'net_amount' }],
  })

  const text = view.text()
  expect(text).toContain('coalesce(sum(d.amount), 0) as net_amount')
  expect(text).toContain('hubspot.deals')
  expect(text).toContain('amount')
  expect(text).toContain('_deleted')
  expect(text).toContain('WHERE')
  expect(text).toContain('hubspot.companies')
  expect(text).toContain('JOIN')
  expect(text).toContain('models.monthly_revenue')
  expect(text).toContain('total_revenue')
  expect(text).toContain('Sales Overview')
  expect(text).toContain('Total Revenue')
  expect(text).toContain('rev-kpi.value')
})

test('clicking upstream and downstream nodes navigates to the source table, model table, or dashboard', () => {
  const view = renderPanel({
    table: 'models.deal_revenue',
    column: 'net_amount',
    lineage: dealRevenueLineage,
    gridColumns: [{ name: 'net_amount' }],
  })

  view.click('hubspot.deals')
  view.click('hubspot.companies')
  view.click('models.monthly_revenue')
  view.click('Total Revenue')
  view.click('rev-kpi.value')

  expect(view.navigated).toEqual([
    { kind: 'table', table: 'hubspot.deals' },
    { kind: 'table', table: 'hubspot.companies' },
    { kind: 'table', table: 'models.monthly_revenue' },
    { kind: 'dashboard', id: 'sales' },
    { kind: 'dashboard', id: 'sales' },
  ])
})

test('clicking a column inside the focused node and Reset emits the chosen column scope', () => {
  const view = renderPanel({
    table: 'models.deal_revenue',
    column: 'net_amount',
    lineage: dealRevenueLineage,
    gridColumns: [{ name: 'id' }, { name: 'net_amount' }],
  })

  view.click('Reset')
  view.click('id')

  expect(view.selectedColumns).toEqual([null, 'id'])
})

test('shows a clear partial lineage notice with navigable nodes when any node is partial', () => {
  const partialLineage: LineageResult = {
    ...dealRevenueLineage,
    partial: true,
    partialNodes: [
      {
        kind: 'model',
        id: 'models.dynamic_deals',
        label: 'models.dynamic_deals',
        dashboardId: null,
        reason: 'Dynamic query_table() call',
      },
      {
        kind: 'widget',
        id: 'broken-kpi',
        label: 'Exec / Broken KPI',
        dashboardId: 'exec',
        reason: 'SQL failed to parse',
      },
    ],
  }

  const view = renderPanel({
    table: 'models.deal_revenue',
    column: 'net_amount',
    lineage: partialLineage,
  })

  const notice = view.container.querySelector('[role="status"]')
  expect(notice?.textContent).toContain('Partial lineage')
  expect(notice?.textContent).toContain('Dynamic query_table() call')
  expect(notice?.textContent).toContain('SQL failed to parse')

  view.click('models.dynamic_deals')
  view.click('Exec / Broken KPI')

  expect(view.navigated).toEqual([
    { kind: 'table', table: 'models.dynamic_deals' },
    { kind: 'dashboard', id: 'exec' },
  ])
})

test('renders source origin summary cleanly when a table has no upstream or downstream links', () => {
  const sourceLineage: LineageResult = {
    target: { table: 'hubspot.deals', tableKind: 'source', column: null },
    partial: false,
    partialNodes: [],
    upstream: { tables: [], projection: [], filters: [] },
    downstream: { models: [], metrics: [], widgets: [], liveValues: [] },
    columns: [{ column: 'id', upstream: [] }],
  }

  const view = renderPanel({
    table: 'hubspot.deals',
    column: null,
    lineage: sourceLineage,
  })

  expect(view.text()).toContain('Source origin')
  expect(view.text()).toContain('no downstream readers')
})

test('renders blocked model health with serving last passing build label on the lineage node', () => {
  const overview = {
    workspace: '/tmp/demo',
    sources: [],
    models: [
      {
        name: 'deal_revenue',
        dependencies: ['hubspot.deals'],
        builtAt: '2026-12-01T09:55:00.000Z',
        error: 'Model "deal_revenue" failed blocking checks: unique_id (2 offending rows)',
        rebuilt: false,
        build: { kind: 'ran', durationMs: 12 },
        checkStatus: 'blocked',
        heldLive: true,
      },
    ],
    dashboards: [],
  } as unknown as Overview

  const view = renderPanel({
    table: 'models.deal_revenue',
    column: null,
    lineage: dealRevenueLineage,
    overview,
  })

  const healthButton = view.container.querySelector(
    'button[aria-label="Blocked · serving last passing build"]',
  )
  expect(healthButton).not.toBeNull()
})
