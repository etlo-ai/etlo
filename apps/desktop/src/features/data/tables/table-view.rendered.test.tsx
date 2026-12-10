import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LineageResult } from '~/lib/engine'
import { projectAround } from '~/features/data/tables/lineage-fixtures'
import type { LineageTarget } from '~/features/data/tables/lineage-panel-model'
import { dispatchTableView, readTableView } from '~/features/data/tables/table-view-store'
import type { BrowseResult, Me, ModelChecksDetail, ModelStatus, Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { TableView } = await import('~/features/data/tables/table-view')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const overview = {
  workspace: '/tmp/demo',
  sources: [],
  models: [],
  dashboards: [],
} as unknown as Overview

function browseFixture(table: string): BrowseResult {
  return {
    columns: [
      { name: 'id', type: 'INTEGER', kind: 'number' },
      { name: 'net_amount', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [{ id: 1, net_amount: 420 }],
    total: 1,
    offset: 0,
    limit: 50,
    sql: `select * from ${table}\nlimit 50`,
    baseSql: `select * from ${table}`,
    durationMs: 2,
  }
}

function tableLineageFixture(table: string): LineageResult {
  return {
    target: { table, tableKind: 'model', column: null },
    partial: false,
    partialNodes: [],
    upstream: {
      tables: [{ table: 'hubspot.deals', tableKind: 'source', direct: true, partial: false }],
      projection: [{ table: 'hubspot.deals', tableKind: 'source', column: 'amount', direct: true }],
      filters: [],
    },
    downstream: {
      models: [],
      metrics: [],
      widgets: [
        {
          dashboardId: 'sales',
          dashboardTitle: 'Sales',
          widgetId: 'rev',
          widgetTitle: 'Revenue',
          column: null,
          via: 'projection',
          clauses: [],
          partial: false,
        },
      ],
      liveValues: [],
    },
    columns: [
      {
        column: 'id',
        upstream: [{ table: 'hubspot.deals', tableKind: 'source', column: 'id', direct: true }],
      },
      {
        column: 'net_amount',
        upstream: [{ table: 'hubspot.deals', tableKind: 'source', column: 'amount', direct: true }],
      },
    ],
  }
}

function columnLineageFixture(table: string, column: string): LineageResult {
  return {
    target: { table, tableKind: 'model', column },
    partial: false,
    partialNodes: [],
    upstream: {
      tables: [{ table: 'hubspot.deals', tableKind: 'source', direct: true, partial: false }],
      projection: [{ table: 'hubspot.deals', tableKind: 'source', column: 'amount', direct: true }],
      filters: [
        {
          table: 'hubspot.deals',
          tableKind: 'source',
          column: '_deleted',
          clauses: ['where'],
          direct: true,
        },
      ],
    },
    downstream: {
      models: [],
      metrics: [],
      widgets: [],
      liveValues: [
        {
          dashboardId: 'sales',
          dashboardTitle: 'Sales',
          blockId: 'intro',
          widgetId: 'rev',
          widgetTitle: 'Revenue',
          column: 'value',
          liveValue: '{{rev.value}}',
          via: 'projection',
        },
      ],
    },
    columns: [],
  }
}

function renderTableView(table: string) {
  dispatchTableView(table, { type: 'data-tab-clicked' })
  dispatchTableView(table, { type: 'lineage-column-picked', column: null })
  dispatchTableView(table, { type: 'data-tab-clicked' })

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const fixture = browseFixture(table)
  queryClient.setQueryData(queryKeys.overview, overview)
  queryClient.setQueryData(queryKeys.schema, {})
  queryClient.setQueryData(queryKeys.tableRows.page(table, [], [], { pageIndex: 0, pageSize: 50 }), fixture)
  queryClient.setQueryData(queryKeys.queryLint(fixture.sql), { warnings: [] })
  queryClient.setQueryData(queryKeys.queryLint(fixture.baseSql), { warnings: [] })
  queryClient.setQueryData(queryKeys.lineage.project, projectAround(tableLineageFixture(table)))
  queryClient.setQueryData(
    queryKeys.lineage.of(table, 'net_amount'),
    columnLineageFixture(table, 'net_amount'),
  )

  const navigated: LineageTarget[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TableView
          table={table}
          backTo="Data"
          onBack={() => {}}
          onNavigate={(target) => navigated.push(target)}
        />
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
    dispatchTableView(table, { type: 'lineage-column-picked', column: null })
    dispatchTableView(table, { type: 'data-tab-clicked' })
  })
  const clickButton = async (text: string) => {
    const target = [...document.body.querySelectorAll('button')].find((candidate) =>
      candidate.textContent?.includes(text),
    )
    expect(target).toBeDefined()
    await act(async () => {
      target!.click()
    })
  }
  return {
    text: () => container.textContent ?? '',
    clickButton,
    navigated,
  }
}

test('clicking the Lineage tab in TableView shows table lineage and navigates to downstream dashboards and models staying in lineage', async () => {
  const view = renderTableView('models.table_view_lineage_tab')

  await view.clickButton('Lineage')
  expect(view.text()).toContain('Pipeline flow')
  expect(view.text()).toContain('hubspot.deals')
  expect(view.text()).toContain('Revenue')

  await view.clickButton('hubspot.deals')
  cleanups.push(() => {
    dispatchTableView('hubspot.deals', { type: 'data-tab-clicked' })
  })
  expect(view.navigated).toEqual([{ kind: 'table', table: 'hubspot.deals' }])
  expect(readTableView('hubspot.deals').tab).toBe('lineage')

  await view.clickButton('Revenue')
  expect(view.navigated).toEqual([
    { kind: 'table', table: 'hubspot.deals' },
    { kind: 'dashboard', id: 'sales' },
  ])
})

test('Edit SQL opens the editor on the whole query, without the limit of the page shown', async () => {
  const table = 'models.table_view_edit_sql'
  const view = renderTableView(table)
  cleanups.push(() => dispatchTableView(table, { type: 'sql-editor-closed' }))
  expect(view.text()).toContain(`select * from ${table} limit 50`)

  await view.clickButton('Edit SQL')

  const { sql } = readTableView(table)
  expect(sql.kind !== 'untouched' ? sql.editor.draft : undefined).toBe(`select * from ${table}`)
})

test('clicking View lineage in a column header opens the Lineage tab focused on that column', async () => {
  const view = renderTableView('models.table_view_column_lineage')

  await view.clickButton('net_amount')
  await view.clickButton('View lineage')

  expect(view.text()).toContain('Focused: net_amount')
  expect(view.text()).toContain('hubspot.deals')
  expect(view.text()).toContain('_deleted')
  expect(view.text()).toContain('rev.value')
})

test('blocked model in TableView shows health badge, failure banner, Checks tab with sample rows, and hides Fix with agent for viewers', async () => {
  const table = 'models.blocked_deals'
  const blockedStatus: ModelStatus = {
    name: 'blocked_deals',
    dependencies: ['hubspot.deals'],
    builtAt: '2026-11-29T12:00:00.000Z',
    error: 'Model "blocked_deals" failed blocking checks',
    rebuilt: false,
    build: { kind: 'ran', durationMs: 14 },
    checkStatus: 'blocked',
    heldLive: true,
  }
  const checksDetail: ModelChecksDetail = {
    model: 'blocked_deals',
    status: 'blocked',
    heldLive: true,
    sidecarError: null,
    ranAt: '2026-11-29T12:00:00.000Z',
    durationMs: 14,
    definitions: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    checks: [
      {
        id: 'unique_id',
        kind: 'unique',
        onFail: 'block',
        status: 'failed',
        offendingCount: 2,
        samplesHidden: false,
        sampleRows: [{ id: 7, duplicate_count: 2 }],
        durationMs: 14,
      },
    ],
  }

  const renderRole = (role: Me['role']) => {
    dispatchTableView(table, { type: 'data-tab-clicked' })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    })
    queryClient.setQueryData(queryKeys.me, {
      subject: { id: `u-${role}`, name: role },
      role,
      workspace: { id: 'ws', name: 'Demo' },
    } satisfies Me)
    const fixture = browseFixture(table)
    queryClient.setQueryData(queryKeys.overview, { ...overview, models: [blockedStatus] })
    queryClient.setQueryData(queryKeys.tableRows.page(table, [], [], { pageIndex: 0, pageSize: 50 }), fixture)
    queryClient.setQueryData(queryKeys.queryLint(fixture.sql), { warnings: [] })
    queryClient.setQueryData(queryKeys.modelChecks.one('blocked_deals'), checksDetail)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <TableView table={table} backTo="Data" onBack={() => {}} onNavigate={() => {}} />
        </QueryClientProvider>,
      ),
    )
    let unmounted = false
    const unmount = () => {
      if (unmounted) return
      unmounted = true
      act(() => root.unmount())
      container.remove()
      queryClient.clear()
      dispatchTableView(table, { type: 'data-tab-clicked' })
    }
    cleanups.push(unmount)
    return {
      text: () => container.textContent ?? '',
      findButton: (label: string) =>
        [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(label)),
      unmount,
    }
  }

  const memberView = renderRole('member')
  expect(memberView.text()).toContain('Blocked')
  expect(memberView.text()).toContain('last passing build')
  expect(memberView.findButton('Fix')).toBeDefined()
  await act(async () => {
    memberView.findButton('View checks')!.click()
  })
  expect(memberView.text()).toContain('unique_id')
  expect(memberView.text()).toContain('2 offending rows')
  expect(memberView.text()).toContain('duplicate_count')
  memberView.unmount()

  const viewerView = renderRole('viewer')
  expect(viewerView.text()).toContain('Blocked')
  expect(viewerView.findButton('Fix')).toBeUndefined()
  await act(async () => {
    viewerView.findButton('Checks')!.click()
  })
  expect(viewerView.text()).toContain('unique_id')
  expect(viewerView.findButton('Fix')).toBeUndefined()
})

test('model detail view displays model-level metadata (description, timeColumn, dimensions with physical column mapping, notes) when present', () => {
  const table = 'models.enriched_deals'
  const detail: ModelChecksDetail = {
    model: 'enriched_deals',
    status: 'none',
    heldLive: false,
    sidecarError: null,
    ranAt: null,
    durationMs: 0,
    definitions: [],
    checks: [],
    description: 'One row per CRM deal with owner and company attributes.',
    timeColumn: 'closed_at',
    dimensions: {
      owner: { label: 'Owner', description: 'Sales rep' },
      region: { label: 'Region', column: 'geo_country', description: 'Mapped country code' },
    },
    notes: 'Use closed_at for won revenue; created_at for new pipeline.',
  }
  dispatchTableView(table, { type: 'data-tab-clicked' })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  const fixture = browseFixture(table)
  queryClient.setQueryData(queryKeys.overview, overview)
  queryClient.setQueryData(queryKeys.tableRows.page(table, [], [], { pageIndex: 0, pageSize: 50 }), fixture)
  queryClient.setQueryData(queryKeys.queryLint(fixture.sql), { warnings: [] })
  queryClient.setQueryData(queryKeys.modelChecks.one('enriched_deals'), detail)

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TableView table={table} backTo="Data" onBack={() => {}} onNavigate={() => {}} />
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
    dispatchTableView(table, { type: 'data-tab-clicked' })
  })

  const trigger = container.querySelector('[data-slot="model-metadata-bar"] button')
  expect(trigger).not.toBeNull()
  expect(trigger?.getAttribute('aria-label')).toBe('Model details')
  act(() => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(document.body.textContent).toContain('One row per CRM deal with owner and company attributes.')
  expect(document.body.textContent).toContain('closed_at')
  expect(document.querySelector('[data-slot="group-label"]')?.textContent).toBe('Dimensions2')
  expect(document.body.textContent).toContain('Owner')
  expect(document.body.textContent).toContain('region → geo_country')
  expect(document.body.textContent).toContain('Use closed_at for won revenue; created_at for new pipeline.')
})

test('model table view displays SQL lint diagnostics and Profile action below the SQL bar', () => {
  const table = 'models.orders_rollup_check'
  const fixture = browseFixture(table)
  dispatchTableView(table, { type: 'data-tab-clicked' })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  const baseSql = `select * from ${table}`
  const sampleWarnings = {
    warnings: [
      {
        code: 'unclustered_range_filter',
        where: 'query',
        message: 'Range filter on created_at scans unclustered row groups.',
        fix: 'Add orderBy: [created_at] on the model.',
      },
    ],
  }
  queryClient.setQueryData(queryKeys.overview, overview)
  queryClient.setQueryData(queryKeys.tableRows.page(table, [], [], { pageIndex: 0, pageSize: 50 }), fixture)
  queryClient.setQueryData(queryKeys.queryLint(fixture.sql), sampleWarnings)
  queryClient.setQueryData(queryKeys.queryLint(baseSql), sampleWarnings)

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TableView table={table} backTo="Data" onBack={() => {}} onNavigate={() => {}} />
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
    dispatchTableView(table, { type: 'data-tab-clicked' })
  })

  expect(container.textContent).not.toContain('Range filter on created_at scans unclustered row groups.')
  expect(container.textContent).not.toContain('Profile')

  const editButton = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Edit SQL'),
  )
  expect(editButton).not.toBeNull()
  act(() => {
    editButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(container.textContent).toContain('Profile')
  expect(container.textContent).toContain('Range filter on created_at scans unclustered row groups.')
  expect(container.textContent).toContain('unclustered_range_filter')
  expect(container.textContent).not.toContain('Add orderBy: [created_at] on the model.')

  const trigger = container.querySelector('[data-slot="sql-lint-warnings"] button')
  expect(trigger).not.toBeNull()
  act(() => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(container.textContent).toContain('Add orderBy: [created_at] on the model.')

  const hideButton = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Hide editor'),
  )
  expect(hideButton).not.toBeNull()
  act(() => {
    hideButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(container.textContent).not.toContain('Range filter on created_at scans unclustered row groups.')
})
