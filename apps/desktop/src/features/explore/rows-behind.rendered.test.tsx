import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { client, type BrowseResult, type ExploreCut, type ExploreRowsLeg } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { RowsBehind } = await import('~/features/explore/rows-behind')
const { MetricExploreView } = await import('~/features/explore/explore-view')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function browseResult(
  columns: { name: string; type: string; kind: 'string' | 'number' }[],
  rows: Record<string, unknown>[],
  total = rows.length,
): BrowseResult {
  return {
    columns,
    rows,
    total,
    offset: 0,
    limit: 50,
    sql: 'select * from t',
    baseSql: 'select * from t',
    durationMs: 2,
  }
}

const LEGS: ExploreRowsLeg[] = [
  { id: 'won_revenue', label: 'Won Revenue', model: 'deals' },
  { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily' },
]

const CUT: ExploreCut = {
  widgetId: 'roas_line',
  filters: { period: '2026-01-01..2026-01-31', grain: 'month' },
  breakdown: 'region',
  narrowings: [{ column: 'region', value: 'EMEA' }],
}

function mount(element: React.ReactElement) {
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>)
  })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })
  return container
}

test('single-table RowsBehind renders unchanged with no leg tabs when legs is empty', async () => {
  const spy = spyOn(client, 'exploreRows').mockResolvedValue(
    browseResult(
      [
        { name: 'id', type: 'INTEGER', kind: 'number' },
        { name: 'region', type: 'VARCHAR', kind: 'string' },
      ],
      [{ id: 1, region: 'EMEA' }],
      1,
    ),
  )
  cleanups.push(() => spy.mockRestore())

  const container = mount(
    <RowsBehind
      target={{ kind: 'dashboard', dashboardId: 'sales' }}
      cut={CUT}
      point={{ x: '2026-01-01' }}
      legs={[]}
      title="Jan 2026"
      onClose={() => {}}
    />,
  )

  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.querySelector('[role="tablist"]')).toBeNull()
  expect(container.textContent).toContain('Rows behind Jan 2026')
  expect(container.textContent).toContain('1 row')
  expect(spy).toHaveBeenCalledTimes(1)
})

test('multi-leg RowsBehind renders one tab per leg with label, row count, and backing model, and switches tabs', async () => {
  const spy = spyOn(client, 'exploreRows').mockImplementation(async (_dashId, input) => {
    if (input.leg === 'ad_spend') {
      return browseResult(
        [
          { name: 'spend_id', type: 'INTEGER', kind: 'number' },
          { name: 'channel', type: 'VARCHAR', kind: 'string' },
        ],
        [
          { spend_id: 101, channel: 'google' },
          { spend_id: 102, channel: 'meta' },
          { spend_id: 103, channel: 'linkedin' },
        ],
        3,
      )
    }
    return browseResult(
      [
        { name: 'id', type: 'INTEGER', kind: 'number' },
        { name: 'owner', type: 'VARCHAR', kind: 'string' },
      ],
      [
        { id: 1, owner: 'alice' },
        { id: 2, owner: 'bob' },
      ],
      2,
    )
  })
  cleanups.push(() => spy.mockRestore())

  const container = mount(
    <RowsBehind
      target={{ kind: 'dashboard', dashboardId: 'marketing' }}
      cut={CUT}
      point={{ x: '2026-01-01', series: 'EMEA' }}
      legs={LEGS}
      title="Jan 2026 · EMEA"
      onClose={() => {}}
    />,
  )

  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="rows-behind"] [role="tab"]')]
  expect(tabs).toHaveLength(2)
  expect(tabs[0]?.textContent).toContain('Won Revenue')
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('2')
  expect(tabs[1]?.textContent).toContain('Ad Spend')
  expect(tabs[1]?.textContent).not.toContain('row')
  expect(container.textContent).toContain('models.deals')
  expect(spy).toHaveBeenCalledTimes(1)

  await act(async () => {
    tabs[1]?.click()
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.textContent).toContain('models.ad_spend_daily')
  expect(tabs[1]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('3')
  expect(spy).toHaveBeenCalledTimes(2)
})

test('standalone metric RowsBehind fetches only the active leg on mount and prefetches inactive legs on focus', async () => {
  const spy = spyOn(client.metrics, 'exploreRows').mockImplementation(async (_metricId, input) => {
    if (input.leg === 'ad_spend') {
      return browseResult([{ name: 'spend_id', type: 'INTEGER', kind: 'number' }], [{ spend_id: 101 }], 1)
    }
    return browseResult([{ name: 'id', type: 'INTEGER', kind: 'number' }], [{ id: 1 }, { id: 2 }], 2)
  })
  cleanups.push(() => spy.mockRestore())

  const container = mount(
    <RowsBehind
      target={{ kind: 'metric', metricId: 'roas' }}
      cut={CUT}
      point={{ x: '2026-01-01', series: 'EMEA' }}
      legs={LEGS}
      title="Jan 2026 · EMEA"
      onClose={() => {}}
    />,
  )

  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="rows-behind"] [role="tab"]')]
  expect(tabs).toHaveLength(2)
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('2')
  expect(tabs[1]?.textContent).not.toContain('row')
  expect(spy).toHaveBeenCalledTimes(1)

  await act(async () => {
    tabs[1]?.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(tabs[1]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('1')
  expect(spy).toHaveBeenCalledTimes(2)
})

test('switching point in RowsBehind keeps the DataGrid mounted with previous rows while fetching and resets pagination to offset 0', async () => {
  let resolveSecond: ((value: BrowseResult) => void) | undefined
  const spy = spyOn(client, 'exploreRows').mockImplementation(async (_dashId, input) => {
    if (input.point?.x === '2026-02-01') {
      return await new Promise<BrowseResult>((resolve) => {
        resolveSecond = resolve
      })
    }
    const offset = input.browse?.offset ?? 0
    return {
      ...browseResult(
        [
          { name: 'id', type: 'INTEGER', kind: 'number' },
          { name: 'owner', type: 'VARCHAR', kind: 'string' },
        ],
        [{ id: offset + 1, owner: 'alice' }],
        100,
      ),
      offset,
    }
  })
  cleanups.push(() => spy.mockRestore())

  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const renderPoint = (x: string, title: string) =>
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RowsBehind
            target={{ kind: 'dashboard', dashboardId: 'sales' }}
            cut={CUT}
            point={{ x }}
            legs={[]}
            title={title}
            onClose={() => {}}
          />
        </QueryClientProvider>,
      )
    })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })

  renderPoint('2026-01-01', 'Jan 2026')
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  const nextPage = container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')
  expect(nextPage).not.toBeNull()
  await act(async () => {
    nextPage?.click()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(spy.mock.calls.at(-1)?.[1].browse?.offset).toBe(50)

  const gridBefore = container.querySelector('[data-slot="data-grid"]')
  expect(gridBefore).not.toBeNull()

  renderPoint('2026-02-01', 'Feb 2026')
  await act(async () => {
    await Promise.resolve()
  })

  expect(spy.mock.calls.at(-1)?.[1].browse?.offset).toBe(0)
  expect(container.querySelector('[data-slot="data-grid"]') === gridBefore).toBe(true)
  expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
  expect(container.querySelector('[data-slot="spinner"]')).toBeNull()
  expect(container.textContent).toContain('alice')

  await act(async () => {
    resolveSecond?.(
      browseResult(
        [
          { name: 'id', type: 'INTEGER', kind: 'number' },
          { name: 'owner', type: 'VARCHAR', kind: 'string' },
        ],
        [{ id: 9, owner: 'bob' }],
        1,
      ),
    )
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.querySelector('[data-slot="data-grid"]') === gridBefore).toBe(true)
  expect(container.textContent).toContain('bob')
  expect(container.textContent).toContain('1 row')
})

test('multi-leg RowsBehind keeps the active leg across point changes without leaking stale counts to inactive tabs', async () => {
  let resolveSecondPoint: ((value: BrowseResult) => void) | undefined
  const spy = spyOn(client, 'exploreRows').mockImplementation(async (_dashId, input) => {
    if (input.point?.x === '2026-02-01') {
      return await new Promise<BrowseResult>((resolve) => {
        resolveSecondPoint = resolve
      })
    }
    if (input.leg === 'ad_spend') {
      return browseResult([{ name: 'spend_id', type: 'INTEGER', kind: 'number' }], [{ spend_id: 101 }], 3)
    }
    return browseResult([{ name: 'id', type: 'INTEGER', kind: 'number' }], [{ id: 1 }], 2)
  })
  cleanups.push(() => spy.mockRestore())

  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const renderPoint = (x: string, title: string) =>
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RowsBehind
            target={{ kind: 'dashboard', dashboardId: 'marketing' }}
            cut={CUT}
            point={{ x, series: 'EMEA' }}
            legs={LEGS}
            title={title}
            onClose={() => {}}
          />
        </QueryClientProvider>,
      )
    })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })

  renderPoint('2026-01-01', 'Jan 2026 · EMEA')
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="rows-behind"] [role="tab"]')]
  await act(async () => {
    tabs[1]?.click()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('2')
  expect(tabs[1]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('3')

  const gridBefore = container.querySelector('[data-slot="data-grid"]')
  renderPoint('2026-02-01', 'Feb 2026 · EMEA')
  await act(async () => {
    await Promise.resolve()
  })

  expect(container.querySelector('[data-slot="data-grid"]') === gridBefore).toBe(true)
  expect(container.textContent).toContain('models.ad_spend_daily')
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')).toBeNull()

  await act(async () => {
    resolveSecondPoint?.(
      browseResult([{ name: 'spend_id', type: 'INTEGER', kind: 'number' }], [{ spend_id: 202 }], 7),
    )
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(tabs[1]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('7')
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')).toBeNull()
})

test('MetricExploreView renders standalone derived metric with shared-dimension narrowing and per-leg Rows behind tabs', async () => {
  const exploreSpy = spyOn(client.metrics, 'explore').mockResolvedValue({
    dashboard: {
      id: '__metric_roas',
      title: 'ROAS',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [{ id: 'roas', title: 'ROAS', type: 'line', metric: 'roas' }],
    },
    widgetDef: { id: 'roas', title: 'ROAS', type: 'line', metric: 'roas' },
    widget: {
      id: 'roas',
      result: {
        columns: [
          { name: 'period', type: 'TIMESTAMP', kind: 'timestamp' },
          { name: 'value', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [{ period: '2026-01-01 00:00:00', value: 2 }],
      },
      error: null,
      cached: false,
      computedAt: '2026-03-15T12:00:00.000Z',
      durationMs: 3,
      dependencies: ['models.deals', 'models.ad_spend_daily'],
      filters: ['period', 'grain'],
      grain: 'month',
      grainColumn: 'period',
      grainFilter: 'grain',
      comparison: null,
      breakdown: null,
      ignoresFilters: false,
    },
    breakdowns: [{ column: 'region', label: 'Region' }],
    breakdown: null,
    hasRows: true,
    rowsColumns: ['region'],
    rowsLegs: LEGS,
    narrowable: {
      x: { kind: 'bucket', column: 'period' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    },
    types: ['line', 'bar', 'table'],
    sql: 'select period, value from __j_roas',
    comparisonSql: null,
    narrowings: [],
    otherGrouped: false,
    filterProblems: {},
    filterCapabilities: {},
    timezone: UTC,
    periodFilterId: 'period',
    comparison: null,
    calculation: null,
    comparisonAvailability: { status: 'available' },
    calculationAvailability: {
      cumulative: { status: 'available' },
      rolling: { status: 'available', windows: [3] },
    },
    comparisonData: null,
    rawSeries: null,
  })
  const rowsSpy = spyOn(client.metrics, 'exploreRows').mockImplementation(async (_metricId, input) => {
    if (input.leg === 'ad_spend') {
      return browseResult([{ name: 'spend_id', type: 'INTEGER', kind: 'number' }], [{ spend_id: 101 }], 1)
    }
    return browseResult([{ name: 'id', type: 'INTEGER', kind: 'number' }], [{ id: 1 }, { id: 2 }], 2)
  })
  cleanups.push(() => {
    exploreSpy.mockRestore()
    rowsSpy.mockRestore()
  })

  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MetricExploreView
          metricId="roas"
          openingPoint={{ x: '2026-01-01 00:00:00' }}
          backTo="Data"
          onBack={() => {}}
          onNavigate={() => {}}
        />
      </QueryClientProvider>,
    )
  })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })

  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.textContent).toContain('ROAS')
  expect(exploreSpy).toHaveBeenCalledTimes(1)
  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="rows-behind"] [role="tab"]')]
  expect(tabs).toHaveLength(2)
  expect(tabs[0]?.textContent).toContain('Won Revenue')
  expect(tabs[0]?.querySelector('[data-slot="tab-count"]')?.textContent).toBe('2')
  expect(tabs[1]?.textContent).toContain('Ad Spend')
  expect(tabs[1]?.textContent).not.toContain('row')
  expect(rowsSpy).toHaveBeenCalledTimes(1)
})
