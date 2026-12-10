import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, expect, test } from 'bun:test'
import { act } from 'react'
import { WidgetSettings } from '~/features/dashboard-editor/settings/widget-settings'
import type { DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (typeof document.getAnimations !== 'function') {
  document.getAnimations = () => []
}
const { createRoot } = await import('react-dom/client')

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const tableWidget = (id: string): WidgetDef => ({
  id,
  title: id,
  type: 'table',
  sql: `select * from ${id}`,
})

const barWidget = (id: string): WidgetDef => ({
  id,
  title: id,
  type: 'bar',
  sql: `select * from ${id}`,
})

const tableData = (id: string, columns: string[]): WidgetData => ({
  id,
  result: {
    columns: columns.map((name) => ({ name, type: 'VARCHAR', kind: 'string' })),
    rows: [],
  },
  error: null,
  cached: false,
  computedAt: '2026-12-07T00:00:00.000Z',
  durationMs: 1,
  dependencies: [],
  filters: [],
  grain: null,
  grainColumn: null,
  grainFilter: null,
  comparison: null,
  breakdown: null,
  ignoresFilters: false,
})

function mountSettings(initial: { widget: WidgetDef; data?: WidgetData; filters?: DashboardFilter[] }) {
  const patches: { id: string; patch: Partial<WidgetDef> }[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = (next: { widget: WidgetDef; data?: WidgetData; filters?: DashboardFilter[] }) =>
    act(() =>
      root.render(
        <WidgetSettings
          widget={next.widget}
          data={next.data}
          set={(patch) => patches.push({ id: next.widget.id, patch })}
          filters={next.filters ?? initial.filters ?? []}
          onClose={() => {}}
          onSelectFilter={() => {}}
          askAgent={() => {}}
          prefillAgent={() => {}}
        />,
      ),
    )
  render(initial)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return { container, render, patches }
}

function selectTab(container: HTMLElement, name: string) {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (candidate) => candidate.textContent?.trim() === name,
  )
  if (!tab) throw new Error(`Missing tab ${name}`)
  act(() => tab.click())
}

async function pressSpace(target: HTMLElement) {
  await act(async () => {
    target.focus()
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }),
    )
    await Promise.resolve()
  })
}

function changeInput(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

test('switching tables cancels an in-flight keyboard column drag instead of mutating the new table', async () => {
  const tableA = tableWidget('table_a')
  const tableB = tableWidget('table_b')
  const { container, render, patches } = mountSettings({
    widget: tableA,
    data: tableData('table_a', ['id', 'revenue']),
  })

  selectTab(container, 'Style')
  const handleA = container.querySelector<HTMLButtonElement>('button[aria-label^="Move Id"]')
  if (!handleA) throw new Error('Missing table A drag handle')
  await pressSpace(handleA)

  render({ widget: tableB, data: tableData('table_b', ['id', 'region']) })

  const styleTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (candidate) => candidate.textContent?.trim() === 'Style',
  )
  expect(styleTab?.getAttribute('aria-selected')).toBe('true')
  expect(container.textContent).toContain('Region')
  expect(container.textContent).not.toContain('Revenue')

  await pressSpace(document.body)

  expect(patches).toEqual([])
})

test('switching charts clears uncommitted axis text while keeping the active tab', () => {
  const chartA = barWidget('chart_a')
  const chartB = barWidget('chart_b')
  const { container, render } = mountSettings({ widget: chartA })

  selectTab(container, 'Style')
  const minA = container.querySelector<HTMLInputElement>('input[aria-label="Value axis minimum"]')
  if (!minA) throw new Error('Missing axis minimum input')
  changeInput(minA, '-')
  expect(minA.value).toBe('-')

  render({ widget: chartB })

  const minB = container.querySelector<HTMLInputElement>('input[aria-label="Value axis minimum"]')
  if (!minB) throw new Error('Missing chart B axis minimum input')
  expect(minB.value).toBe('')
})

test('chart style tab edits legend, missing values, donut style, axis titles, reference entries, and dashed series', () => {
  const lineWidget: WidgetDef = {
    id: 'trend',
    title: 'Trend',
    type: 'line',
    sql: 'select month, revenue, target from t',
    x: 'month',
    y: ['revenue', 'target'],
    columns: { target: { axis: 'right' } },
    referenceLines: [
      { value: 50, to: 100, label: 'Band' },
      { x: '2026-02', label: 'Launch' },
    ],
  }
  const { container, patches, render } = mountSettings({
    widget: lineWidget,
    data: tableData('trend', ['month', 'revenue', 'target']),
  })

  selectTab(container, 'Style')

  const rightChip = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Right',
  )
  act(() => rightChip?.click())
  expect(patches.at(-1)?.patch).toEqual({ legend: 'right' })

  const connectChip = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Connect',
  )
  act(() => connectChip?.click())
  expect(patches.at(-1)?.patch).toEqual({ missing: 'connect' })

  const xTitle = container.querySelector<HTMLInputElement>('input[aria-label="X axis title"]')!
  changeInput(xTitle, 'Month')
  expect(patches.at(-1)?.patch).toEqual({ xAxis: { label: 'Month' } })

  const yTitle = container.querySelector<HTMLInputElement>('input[aria-label="Y axis title"]')!
  changeInput(yTitle, 'Revenue')
  expect(patches.at(-1)?.patch).toEqual({ yAxis: { label: 'Revenue' } })

  const rightYTitle = container.querySelector<HTMLInputElement>('input[aria-label="Right Y axis title"]')!
  changeInput(rightYTitle, 'Target')
  expect(patches.at(-1)?.patch).toEqual({ yAxis: { rightLabel: 'Target' } })

  const bandTo = container.querySelector<HTMLInputElement>('input[aria-label="Goal band 1 to"]')!
  changeInput(bandTo, '120')
  expect(patches.at(-1)?.patch).toEqual({
    referenceLines: [
      { value: 50, to: 120, label: 'Band' },
      { x: '2026-02', label: 'Launch' },
    ],
  })

  const eventX = container.querySelector<HTMLInputElement>('input[aria-label="Event marker 2 x value"]')!
  changeInput(eventX, '2026-03')
  expect(patches.at(-1)?.patch).toEqual({
    referenceLines: [
      { value: 50, to: 100, label: 'Band' },
      { x: '2026-03', label: 'Launch' },
    ],
  })

  const dashedSwitch = container.querySelector<HTMLElement>('[aria-label="Target dashed"]')!
  act(() => dashedSwitch.click())
  expect(patches.at(-1)?.patch).toEqual({
    columns: { target: { axis: 'right', dashed: true } },
  })

  render({
    widget: { id: 'share', title: 'Share', type: 'pie', sql: 'select k, v from t', x: 'k', y: 'v' },
    data: tableData('share', ['k', 'v']),
  })
  const pieChip = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Pie',
  )
  act(() => pieChip?.click())
  expect(patches.at(-1)?.patch).toEqual({ donut: false })
})

test('editing a numeric X event marker on a bar chart preserves x as a number', () => {
  const widget: WidgetDef = {
    id: 'yearly',
    title: 'Yearly',
    type: 'bar',
    sql: 'select year, revenue from t',
    x: 'year',
    y: 'revenue',
    referenceLines: [{ x: 2024, label: 'Launch' }],
  }
  const data: WidgetData = {
    ...tableData('yearly', []),
    result: {
      columns: [
        { name: 'year', type: 'INTEGER', kind: 'number' },
        { name: 'revenue', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [
        { year: 2024, revenue: 100 },
        { year: 2025, revenue: 200 },
      ],
    },
  }
  const { container, patches } = mountSettings({ widget, data })

  selectTab(container, 'Style')
  const eventX = container.querySelector<HTMLInputElement>('input[aria-label="Event marker 1 x value"]')!
  changeInput(eventX, '2025')
  expect(patches.at(-1)?.patch).toEqual({
    referenceLines: [{ x: 2025, label: 'Launch' }],
  })
})

test('shows Legend control on a breakdown-split single-y metric chart', () => {
  const widget: WidgetDef = {
    id: 'rev_by_region',
    title: 'Revenue by region',
    type: 'line',
    metric: 'revenue',
    y: 'value',
    breakdown: 'region',
  }
  const baseData: WidgetData = {
    ...tableData('rev_by_region', []),
    resolved: {
      title: 'Revenue by region',
      x: 'period',
      y: 'value',
      series: 'series',
      breakdowns: [{ column: 'region', label: 'Region' }],
    },
    result: {
      columns: [
        { name: 'period', type: 'DATE', kind: 'date' },
        { name: 'series', type: 'VARCHAR', kind: 'string' },
        { name: 'value', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [],
    },
  }
  const { container, patches, render } = mountSettings({
    widget,
    data: { ...baseData, breakdown: null },
  })

  selectTab(container, 'Style')
  expect(container.querySelector('[aria-label="Legend"]')).toBeNull()

  render({ widget, data: { ...baseData, breakdown: 'region' } })
  expect(container.querySelector('[aria-label="Legend"]')).not.toBeNull()
  const rightChip = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Right',
  )
  act(() => rightChip?.click())
  expect(patches.at(-1)?.patch).toEqual({ legend: 'right' })
})

test('Behaviour tab offers Ignore all filters and per-filter ignore toggles that stay visible when toggled on', () => {
  const filters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] },
    { id: 'unused', label: 'Unused', type: 'text' },
  ]
  const widget: WidgetDef = {
    id: 'rev',
    title: 'Revenue',
    type: 'kpi',
    sql: 'select 1 as value',
  }
  const { container, patches, render } = mountSettings({
    widget,
    data: { ...tableData('rev', ['value']), filters: ['period', 'region'] },
    filters,
  })

  selectTab(container, 'Behaviour')
  const periodSwitch = container.querySelector<HTMLElement>('[aria-label="Ignore Period"]')!
  const regionSwitch = container.querySelector<HTMLElement>('[aria-label="Ignore Region"]')!
  expect(periodSwitch).not.toBeNull()
  expect(regionSwitch).not.toBeNull()
  expect(container.querySelector('[aria-label="Ignore Unused"]')).toBeNull()

  act(() => periodSwitch.click())
  expect(patches.at(-1)?.patch).toEqual({ ignoresFilters: ['period'] })

  render({
    widget: { ...widget, ignoresFilters: ['period'] },
    data: { ...tableData('rev', ['value']), filters: ['region'], ignoresFilters: ['period'] },
    filters,
  })
  const periodStillShown = container.querySelector<HTMLElement>('[aria-label="Ignore Period"]')!
  expect(periodStillShown).not.toBeNull()
  act(() => periodStillShown.click())
  expect(patches.at(-1)?.patch).toEqual({ ignoresFilters: undefined })
})
