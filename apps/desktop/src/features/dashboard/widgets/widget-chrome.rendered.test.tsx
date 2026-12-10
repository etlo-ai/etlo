import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import type { DashboardFilter, FilterValues, SelectItemValue, WidgetData, WidgetDef } from '~/lib/engine'
import { createStore } from '~/lib/store'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ProjectTimezoneProvider } = await import('~/features/dashboard/filters/project-today')
const { Widget } = await import('~/features/dashboard/widgets/widget')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const emptyFilterStateStore = createStore<FilterValues, object>({}, () => ({}))

function mountWidget(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const renderNode = (next: ReactNode) => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ProjectTimezoneProvider timezone={UTC}>{next}</ProjectTimezoneProvider>
        </QueryClientProvider>,
      )
    })
  }
  renderNode(node)
  const unmount = () => {
    act(() => {
      root.unmount()
    })
    queryClient.clear()
    container.remove()
  }
  cleanups.push(unmount)
  return { container, rerender: renderNode, unmount }
}

function makeData(
  rows: NonNullable<WidgetData['result']>['rows'],
  columns: NonNullable<WidgetData['result']>['columns'],
): WidgetData {
  return {
    id: 'w1',
    result: { columns, rows },
    error: null,
    cached: false,
    computedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    durationMs: 12,
    dependencies: [],
    filters: [],
    grain: null,
    grainColumn: null,
    grainFilter: null,
    breakdown: null,
    ignoresFilters: false,
    comparison: null,
  }
}

async function openMenu(container: HTMLElement) {
  const trigger = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
  expect(trigger).not.toBeNull()
  await act(async () => {
    trigger.click()
    await Promise.resolve()
  })
}

function findMenuItem(text: string): HTMLElement | undefined {
  const items = Array.from(document.querySelectorAll('[data-slot="menu-item"]')) as HTMLElement[]
  return items.find((item) => item.textContent?.trim() === text)
}

test('Widget flips a chart inline via View as table with a dismissible Table pill and shows Updated footer', async () => {
  const widget: WidgetDef = {
    id: 'rev_by_region',
    title: 'Revenue by region',
    description: 'Long description that might truncate on narrow cards',
    type: 'bar',
    x: 'region',
    y: 'revenue',
    sql: '',
  }
  const data = makeData(
    [
      { region: 'EMEA', revenue: 500 },
      { region: 'US', revenue: 800 },
    ],
    [
      { name: 'region', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
  )

  const { container } = mountWidget(
    <Widget
      widget={widget}
      data={data}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  expect(container.querySelectorAll('[data-widget-mode-pill]')).toHaveLength(0)
  expect(
    container.querySelector('[data-slot="card-description"] [data-slot="tooltip-trigger"]')?.textContent,
  ).toBe(widget.description)

  await openMenu(container)
  expect(findMenuItem('View as table')).toBeDefined()
  expect(findMenuItem('Copy image')).toBeDefined()
  expect(findMenuItem('Download CSV')).toBeDefined()
  expect(document.querySelector('[data-widget-updated]')?.textContent).toMatch(/Updated \d+m ago/)

  await act(async () => {
    findMenuItem('View as table')!.click()
    await Promise.resolve()
  })

  const pill = container.querySelector('[data-widget-mode-pill]') as HTMLButtonElement | null
  expect(pill?.textContent).toContain('Table')
  expect(container.querySelector('table')).not.toBeNull()
  expect(container.querySelectorAll('tbody tr')).toHaveLength(2)

  await act(async () => {
    pill!.click()
    await Promise.resolve()
  })
  expect(container.querySelectorAll('[data-widget-mode-pill]')).toHaveLength(0)
  expect(container.querySelectorAll('table')).toHaveLength(0)
})

function stubChartSize(widthPx: number, heightPx: number) {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => widthPx })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => heightPx })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
    if (originalHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalHeight)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  })
}

test('Widget draws a scatter, offers it as a table, an image and a CSV, and Cmd-click filters by the picked series', async () => {
  stubChartSize(480, 280)
  const widget: WidgetDef = {
    id: 'deal_scatter',
    title: 'Deal size against days to close',
    type: 'scatter',
    x: 'days_to_close',
    y: 'amount',
    series: 'segment',
    label: 'company',
    sql: '',
  }
  const data = makeData(
    [
      { company: 'Acme', segment: 'Enterprise', days_to_close: 90, amount: 120_000 },
      { company: 'Birch', segment: 'SMB', days_to_close: 21, amount: 8000 },
      { company: 'Cobalt', segment: 'Enterprise', days_to_close: 64, amount: 75_000 },
    ],
    [
      { name: 'company', type: 'VARCHAR', kind: 'string' },
      { name: 'segment', type: 'VARCHAR', kind: 'string' },
      { name: 'days_to_close', type: 'DOUBLE', kind: 'number' },
      { name: 'amount', type: 'DOUBLE', kind: 'number' },
    ],
  )
  const segmentFilter: DashboardFilter = { id: 'segment', type: 'select', label: 'Segment', options: [] }
  const filtered: [string, SelectItemValue][] = []

  const { container } = mountWidget(
    <Widget
      widget={widget}
      data={data}
      dashboardId="sales"
      filters={[segmentFilter]}
      filterStateStore={emptyFilterStateStore}
      onFilter={(filter, value) => filtered.push([filter.id, value])}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  const points = () => [...container.querySelectorAll('[data-slot="chart-point"]')]
  expect(points()).toHaveLength(3)

  act(() => {
    points()[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
  })
  expect(filtered).toEqual([['segment', 'SMB']])

  await openMenu(container)
  expect(findMenuItem('View as table')).toBeDefined()
  expect(findMenuItem('Copy image')).toBeDefined()
  expect(findMenuItem('Download CSV')).toBeDefined()

  await act(async () => {
    findMenuItem('View as table')!.click()
    await Promise.resolve()
  })
  expect(container.querySelector('[data-widget-mode-pill]')?.textContent).toContain('Table')
  expect(container.querySelectorAll('tbody tr')).toHaveLength(3)
  expect(points()).toHaveLength(0)
})

test('WidgetMenu offers Search rows only when table has more than 10 rows', async () => {
  const widget: WidgetDef = { id: 'accounts', title: 'Accounts', type: 'table', sql: '' }
  const makeRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `Row ${i + 1}`, total: i + 1 }))
  const columns = [
    { name: 'name', type: 'VARCHAR', kind: 'string' as const },
    { name: 'total', type: 'BIGINT', kind: 'number' as const },
  ]

  const small = mountWidget(
    <Widget
      widget={widget}
      data={makeData(makeRows(10), columns)}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )
  await openMenu(small.container)
  expect(findMenuItem('Search rows')).toBeUndefined()
  expect(findMenuItem('Copy image')).toBeUndefined()
  expect(findMenuItem('Download CSV')).toBeDefined()
  small.unmount()

  const large = mountWidget(
    <Widget
      widget={widget}
      data={makeData(makeRows(12), columns)}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )
  await openMenu(large.container)
  const searchItem = findMenuItem('Search rows')
  expect(searchItem).toBeDefined()
  await act(async () => {
    searchItem!.click()
    await Promise.resolve()
  })
  expect(large.container.querySelector('[data-table-search]')).not.toBeNull()
})

test('WidgetMenu offers Pivot Display submenu and shows dismissible percent pill when non-default', async () => {
  const widget: WidgetDef = {
    id: 'points',
    title: 'Points',
    type: 'pivot',
    x: 'driver',
    series: 'round',
    y: 'points',
    sql: '',
  }
  const data = makeData(
    [
      { driver: 'Norris', round: 'R1', points: 20 },
      { driver: 'Norris', round: 'R2', points: 80 },
    ],
    [
      { name: 'driver', type: 'VARCHAR', kind: 'string' },
      { name: 'round', type: 'VARCHAR', kind: 'string' },
      { name: 'points', type: 'DOUBLE', kind: 'number' },
    ],
  )

  const { container } = mountWidget(
    <Widget
      widget={widget}
      data={data}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  await openMenu(container)
  const subTrigger = document.querySelector('[role="menuitem"][aria-haspopup="menu"]') as HTMLElement | null
  expect(subTrigger?.textContent).toContain('Display')

  await act(async () => {
    subTrigger!.click()
    await Promise.resolve()
  })

  const radioItems = Array.from(document.querySelectorAll('[role="menuitemradio"]')) as HTMLElement[]
  const rowPct = radioItems.find((item) => item.textContent?.trim() === '% of row')
  expect(rowPct).toBeDefined()

  await act(async () => {
    rowPct!.click()
    await Promise.resolve()
  })

  const pill = container.querySelector('[data-widget-mode-pill]') as HTMLButtonElement | null
  expect(pill?.textContent).toContain('% of row')
  expect(container.querySelector('tbody td')?.textContent).toBe('20%')

  await act(async () => {
    pill!.click()
    await Promise.resolve()
  })
  expect(container.querySelectorAll('[data-widget-mode-pill]')).toHaveLength(0)
  expect(container.querySelector('tbody td')?.textContent).toBe('20')
})

test('Widget syncs table sort immediately when saved widget.sort changes while mounted', () => {
  const data = makeData(
    [
      { name: 'Beta', total: 20 },
      { name: 'Alpha', total: 10 },
      { name: 'Gamma', total: 30 },
    ],
    [
      { name: 'name', type: 'VARCHAR', kind: 'string' },
      { name: 'total', type: 'BIGINT', kind: 'number' },
    ],
  )
  const baseWidget: WidgetDef = {
    id: 'accounts',
    title: 'Accounts',
    type: 'table',
    sort: { column: 'total', direction: 'asc' },
    sql: '',
  }

  const { container, rerender } = mountWidget(
    <Widget
      widget={baseWidget}
      data={data}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  expect(container.querySelector('tbody tr td')?.textContent).toBe('Alpha')

  rerender(
    <Widget
      widget={{ ...baseWidget, sort: { column: 'total', direction: 'desc' } }}
      data={data}
      dashboardId="sales"
      filters={[]}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  expect(container.querySelector('tbody tr td')?.textContent).toBe('Gamma')
})

test('Widget flipped to View as table Cmd-clicks status cell into the status filter, not the chart x filter', async () => {
  const country: DashboardFilter = { id: 'country', label: 'Country', type: 'select' }
  const status: DashboardFilter = { id: 'status', label: 'Status', type: 'select' }
  const applied: { filterId: string; value: SelectItemValue }[] = []
  const widget: WidgetDef = {
    id: 'deals',
    title: 'Deals',
    type: 'bar',
    x: 'country',
    y: 'deals',
    sql: '',
  }
  const data = makeData(
    [{ country: 'US', status: 'Won', deals: 12 }],
    [
      { name: 'country', type: 'VARCHAR', kind: 'string' },
      { name: 'status', type: 'VARCHAR', kind: 'string' },
      { name: 'deals', type: 'BIGINT', kind: 'number' },
    ],
  )

  const { container } = mountWidget(
    <Widget
      widget={widget}
      data={data}
      dashboardId="sales"
      filters={[country, status]}
      filterStateStore={emptyFilterStateStore}
      onFilter={(filter, value) => applied.push({ filterId: filter.id, value })}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )

  await openMenu(container)
  await act(async () => {
    findMenuItem('View as table')!.click()
    await Promise.resolve()
  })

  const statusCell = container.querySelectorAll('tbody tr td')[1] as HTMLElement
  expect(statusCell.textContent).toBe('Won')
  act(() => {
    statusCell.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
  })
  expect(applied).toEqual([{ filterId: 'status', value: 'Won' }])
})

test('Widget renders Fixed <Label> and Fixed N filters badges for partial ignoresFilters', () => {
  const filters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] },
  ]
  const data = makeData([{ value: 42 }], [{ name: 'value', type: 'BIGINT', kind: 'number' }])
  const baseWidget: WidgetDef = { id: 'customers', title: 'Customers', type: 'kpi', sql: '' }

  const { container, rerender } = mountWidget(
    <Widget
      widget={{ ...baseWidget, ignoresFilters: ['period'] }}
      data={{ ...data, ignoresFilters: ['period'] }}
      dashboardId="sales"
      filters={filters}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )
  expect(container.querySelector('[data-slot="widget-title"]')?.textContent).toContain('Fixed Period')

  rerender(
    <Widget
      widget={{ ...baseWidget, ignoresFilters: ['period', 'region'] }}
      data={{ ...data, ignoresFilters: ['period', 'region'] }}
      dashboardId="sales"
      filters={filters}
      filterStateStore={emptyFilterStateStore}
      onFilter={() => {}}
      onDrill={() => {}}
      onNavigate={() => {}}
      onExplore={() => {}}
    />,
  )
  expect(container.querySelector('[data-slot="widget-title"]')?.textContent).toContain('Fixed 2 filters')
})
