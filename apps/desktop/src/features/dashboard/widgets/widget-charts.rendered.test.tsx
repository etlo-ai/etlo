import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { UTC } from '@etlo/calendar'
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { act, type ReactElement } from 'react'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import type { WidgetDef } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ProjectTimezoneProvider } = await import('~/features/dashboard/filters/project-today')
const { ChartContainer } = await import('~/components/ui/chart')
const { ChartWidget, PieWidget } = await import('~/features/dashboard/widgets/widget-charts')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function renderView(element: ReactElement) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(<ProjectTimezoneProvider timezone={UTC}>{element}</ProjectTimezoneProvider>))
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return {
    container,
    legendItems: () => [...container.querySelectorAll<HTMLElement>('[data-slot="chart-legend-item"]')],
    showAllButton: () =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Show all'),
  }
}

const EMPTY_RESULT: Result = {
  columns: [
    { name: 'month', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [],
}

const SERIES_RESULT: Result = {
  columns: [
    { name: 'month', type: 'VARCHAR', kind: 'string' },
    { name: 'region', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { month: '2026-01-01', region: 'US', revenue: 100 },
    { month: '2026-01-01', region: 'EU', revenue: 60 },
    { month: '2026-01-01', region: 'APAC', revenue: 40 },
  ],
}

const TREND_RESULT: Result = {
  columns: [
    { name: 'month', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { month: '2026-01-01', revenue: 100 },
    { month: '2026-02-01', revenue: 240 },
    { month: '2026-03-01', revenue: 140 },
  ],
}

function stubElementSize() {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 480 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 240 })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
    if (originalHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalHeight)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  })
}

const PIE_RESULT: Result = {
  columns: [
    { name: 'channel', type: 'VARCHAR', kind: 'string' },
    { name: 'users', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { channel: 'Direct', users: 50 },
    { channel: 'Organic', users: 30 },
    { channel: 'Referral', users: 20 },
  ],
}

function makeWidget(type: WidgetDef['type'], overrides: Partial<WidgetDef> = {}): WidgetDef {
  return {
    id: 'w1',
    title: 'Metric',
    type,
    x: 'month',
    y: 'revenue',
    sql: '',
    ...overrides,
  }
}

test('empty bar, line, area and pie charts render No rows', () => {
  for (const type of ['bar', 'line', 'area'] as const) {
    const view = renderView(<ChartWidget breakdown={null} widget={makeWidget(type)} result={EMPTY_RESULT} />)
    expect(view.container.textContent).toBe('No rows')
  }
  const pie = renderView(<PieWidget widget={makeWidget('pie')} result={EMPTY_RESULT} />)
  expect(pie.container.textContent).toBe('No rows')
})

test('chart legend toggles, solos, restores with Show all, and forwards Cmd/Ctrl-click to onPick', () => {
  const picks: ChartPick[] = []
  const view = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', { series: 'region' })}
      result={SERIES_RESULT}
      onPick={(pick) => picks.push(pick)}
    />,
  )

  expect(view.legendItems()).toHaveLength(3)
  expect(view.showAllButton()).toBeUndefined()

  act(() => {
    view.legendItems()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(view.legendItems()[0]!.hasAttribute('data-hidden')).toBe(true)
  expect(view.showAllButton()).toBeDefined()

  act(() => {
    view.showAllButton()!.click()
  })
  expect(view.legendItems().every((item) => !item.hasAttribute('data-hidden'))).toBe(true)
  expect(view.showAllButton()).toBeUndefined()

  act(() => {
    view
      .legendItems()[1]!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true, detail: 1 }))
  })
  expect(view.legendItems().map((item) => item.hasAttribute('data-hidden'))).toEqual([true, false, true])

  act(() => {
    view.legendItems()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, detail: 1 }))
  })
  expect(picks).toHaveLength(1)
  expect(picks[0]!.series).toEqual({ column: 'region', value: 'US' })
  expect(view.legendItems().map((item) => item.hasAttribute('data-hidden'))).toEqual([true, false, true])
})

test('chart legend toggles stay off in edit mode', () => {
  const view = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', { series: 'region' })}
      result={SERIES_RESULT}
      inEditor
    />,
  )

  act(() => {
    view.legendItems()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(view.legendItems()[0]!.hasAttribute('data-hidden')).toBe(false)
  expect(view.showAllButton()).toBeUndefined()
})

test('pie legend toggles slice visibility and Show all restores hidden slices', () => {
  const view = renderView(
    <PieWidget widget={makeWidget('pie', { x: 'channel', y: 'users' })} result={PIE_RESULT} />,
  )

  expect(view.legendItems()).toHaveLength(3)
  act(() => {
    view.legendItems()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(view.legendItems()[0]!.hasAttribute('data-hidden')).toBe(true)
  expect(view.showAllButton()).toBeDefined()

  act(() => {
    view.showAllButton()!.click()
  })
  expect(view.legendItems().every((item) => !item.hasAttribute('data-hidden'))).toBe(true)
  expect(view.showAllButton()).toBeUndefined()
})

test('pie widget applies syncedColors with per-widget columns.<slice>.color taking precedence', () => {
  const syncedColors = new Map<string, string>([
    ['Direct', 'chart-4'],
    ['Organic', 'chart-5'],
  ])
  const view = renderView(
    <PieWidget
      widget={makeWidget('pie', {
        x: 'channel',
        y: 'users',
        columns: { Direct: { color: '#22c55e' } },
      })}
      result={PIE_RESULT}
      syncedColors={syncedColors}
    />,
  )

  const chart = view.container.querySelector<HTMLElement>('[data-slot="chart"]')
  expect(chart?.style.getPropertyValue('--color-s0')).toBe('#22c55e')
  expect(chart?.style.getPropertyValue('--color-s1')).toBe('var(--chart-5)')
  expect(chart?.style.getPropertyValue('--color-s2')).toBe('var(--chart-3)')
})

test('line and area charts draw straight segments by default and cubic curves only when smooth is chosen', () => {
  stubElementSize()
  const curvePath = (view: ReturnType<typeof renderView>, selector: string) =>
    view.container.querySelector<SVGPathElement>(selector)?.getAttribute('d') ?? ''

  const defaultLine = renderView(
    <ChartWidget breakdown={null} widget={makeWidget('line')} result={TREND_RESULT} />,
  )
  expect(curvePath(defaultLine, '[data-slot="chart-line"]')).toContain('L')
  expect(curvePath(defaultLine, '[data-slot="chart-line"]')).not.toContain('C')

  const defaultArea = renderView(
    <ChartWidget breakdown={null} widget={makeWidget('area')} result={TREND_RESULT} />,
  )
  expect(curvePath(defaultArea, '[data-slot="chart-area"]')).toContain('L')
  expect(curvePath(defaultArea, '[data-slot="chart-area"]')).not.toContain('C')

  const smoothLine = renderView(
    <ChartWidget breakdown={null} widget={makeWidget('line', { curve: 'smooth' })} result={TREND_RESULT} />,
  )
  expect(curvePath(smoothLine, '[data-slot="chart-line"]')).toContain('C')
})

test('vertical bar charts render value labels, open-bucket chart-bar attributes, and GPU scaleY animation timing', () => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'))
  stubElementSize()
  const view = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', { labels: true })}
      result={{
        columns: TREND_RESULT.columns,
        rows: [
          { month: '2026-01-01', revenue: 100 },
          { month: '2026-02-01', revenue: 240 },
          { month: '2026-11-01', revenue: 140 },
        ],
      }}
    />,
  )
  const barPaths = [...view.container.querySelectorAll<SVGPathElement>('[data-slot="chart-bar"]')]
  expect(barPaths.length).toBe(2)
  expect(barPaths.every((path) => path.getAttribute('data-series') === '0')).toBe(true)

  const labels = [...view.container.querySelectorAll<SVGTextElement>('[data-bar-label]')].map(
    (node) => node.textContent,
  )
  expect(labels).toEqual(['100', '240', '140'])

  const animatedGroup = view.container.querySelector<SVGGElement>('.chart-bar-draw-in')
  expect(animatedGroup).not.toBeNull()
  expect(animatedGroup?.style.getPropertyValue('--chart-draw-duration')).toBe('200ms')
})

test('line charts render DenseLines with zero getTotalLength calls on redraws, open-bucket dashes, gaps, legend toggles, and drill picks', () => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'))
  stubElementSize()
  let totalLengthCalls = 0
  const protos = [globalThis.SVGPathElement?.prototype, globalThis.SVGElement?.prototype].filter(Boolean) as {
    getTotalLength?: () => number
  }[]
  const originals = protos.map((proto) => proto.getTotalLength)
  for (const proto of protos) {
    proto.getTotalLength = () => {
      totalLengthCalls += 1
      return 100
    }
  }
  cleanups.push(() => {
    protos.forEach((proto, index) => {
      if (originals[index]) proto.getTotalLength = originals[index]
      else delete proto.getTotalLength
    })
  })

  const picks: ChartPick[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const lineWidget = makeWidget('line', {
    y: ['revenue', 'cost'],
    columns: { cost: { axis: 'right' } },
  })
  const initialResult: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
      { name: 'cost', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01-01', revenue: 100, cost: 40 },
      { month: '2026-02-01', revenue: null, cost: 55 },
      { month: '2026-03-01', revenue: 180, cost: 60 },
      { month: '2026-11-01', revenue: 210, cost: 75 },
    ],
  }
  const shiftedResult: Result = {
    ...initialResult,
    rows: [
      { month: '2026-01-01', revenue: 120, cost: 50 },
      { month: '2026-02-01', revenue: 150, cost: 65 },
      { month: '2026-03-01', revenue: 190, cost: 70 },
      { month: '2026-11-01', revenue: 230, cost: 80 },
    ],
  }

  act(() => {
    root.render(
      <ProjectTimezoneProvider timezone={UTC}>
        <ChartWidget
          breakdown={null}
          widget={lineWidget}
          result={initialResult}
          onPick={(p) => picks.push(p)}
        />
      </ProjectTimezoneProvider>,
    )
  })
  expect(totalLengthCalls).toBe(0)
  const initialLineGroup = container.querySelector<SVGGElement>('.chart-line-draw-in')
  expect(initialLineGroup?.style.getPropertyValue('--chart-draw-duration')).toBe('200ms')
  const openDashed = [...container.querySelectorAll<SVGPathElement>('[data-slot="chart-line"]')].filter(
    (path) => path.getAttribute('stroke-dasharray') === '4 4',
  )
  expect(openDashed.length).toBeGreaterThan(0)
  expect(container.querySelectorAll('[data-line-isolated-dot]').length).toBe(1)

  act(() => {
    root.render(
      <ProjectTimezoneProvider timezone={UTC}>
        <ChartWidget
          breakdown={null}
          widget={lineWidget}
          result={shiftedResult}
          onPick={(p) => picks.push(p)}
        />
      </ProjectTimezoneProvider>,
    )
  })
  expect(totalLengthCalls).toBe(0)
  const shiftedLineGroup = container.querySelector<SVGGElement>('[data-chart-motion="morph"]')
  expect(shiftedLineGroup?.style.getPropertyValue('--chart-draw-duration')).toBe('140ms')

  const firstLine = container.querySelector<SVGPathElement>('[data-slot="chart-line"][data-series="0"]')
  expect(firstLine).not.toBeNull()
  act(() => {
    firstLine!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 80 }))
  })
  expect(picks).toHaveLength(1)
  expect(picks[0]!.x?.column).toBe('month')

  const legendItems = [...container.querySelectorAll<HTMLElement>('[data-slot="chart-legend-item"]')]
  expect(legendItems).toHaveLength(2)
  act(() => {
    legendItems[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(container.querySelectorAll('[data-slot="chart-line"][data-series="0"]')).toHaveLength(0)
  expect(container.querySelectorAll('[data-slot="chart-line"][data-series="1"]').length).toBeGreaterThan(0)
})

test('combo bar and line chart renders both DenseBars and DenseLines with dual axes and labels', () => {
  stubElementSize()
  const view = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', {
        y: ['revenue', 'rate'],
        labels: true,
        columns: { rate: { mark: 'line', axis: 'right' } },
      })}
      result={{
        columns: [
          { name: 'month', type: 'VARCHAR', kind: 'string' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
          { name: 'rate', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { month: '2026-01-01', revenue: 100, rate: 0.25 },
          { month: '2026-02-01', revenue: 240, rate: 0.4 },
          { month: '2026-03-01', revenue: 180, rate: 0.35 },
        ],
      }}
    />,
  )
  expect(view.container.querySelectorAll('[data-slot="chart-bar"][data-series="0"]')).toHaveLength(1)
  expect(view.container.querySelectorAll('[data-slot="chart-line"][data-series="1"]')).toHaveLength(1)
  expect(view.container.querySelectorAll('[data-bar-label]')).toHaveLength(3)
  expect(view.container.querySelectorAll('[data-line-label]').length).toBeGreaterThan(0)
})

test('ChartContainer keeps the SizedChart DOM node mounted when footer toggles', () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const config = { revenue: { label: 'Revenue', color: 'var(--chart-1)' } }
  act(() => {
    root.render(
      <ChartContainer config={config}>
        <div data-probe="chart-body" />
      </ChartContainer>,
    )
  })
  const sizedBefore = container.querySelector('[data-slot="chart"] > div')
  expect(sizedBefore).not.toBeNull()

  act(() => {
    root.render(
      <ChartContainer config={config} footer={<div data-probe="legend">Legend</div>}>
        <div data-probe="chart-body" />
      </ChartContainer>,
    )
  })
  const sizedAfter = container.querySelector('[data-slot="chart"] > div')
  expect(sizedAfter).toBe(sizedBefore)
  expect(container.querySelector('[data-probe="legend"]')).not.toBeNull()

  act(() => {
    root.render(
      <ChartContainer config={config}>
        <div data-probe="chart-body" />
      </ChartContainer>,
    )
  })
  expect(container.querySelector('[data-slot="chart"] > div')).toBe(sizedBefore)
})

test('legend placement supports none, top, and right orientation on cartesian and pie charts', () => {
  const hidden = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', { series: 'region', legend: 'none' })}
      result={SERIES_RESULT}
    />,
  )
  expect(hidden.legendItems()).toHaveLength(0)

  const top = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('bar', { series: 'region', legend: 'top' })}
      result={SERIES_RESULT}
    />,
  )
  const topChart = top.container.querySelector('[data-slot="chart"]')!
  expect(topChart.firstElementChild?.getAttribute('data-slot')).toBe('chart-legend')

  const right = renderView(
    <PieWidget
      widget={makeWidget('pie', { x: 'channel', y: 'users', legend: 'right' })}
      result={PIE_RESULT}
    />,
  )
  const rightLegend = right.container.querySelector('[data-slot="chart-legend"]')!
  expect(rightLegend.getAttribute('data-orientation')).toBe('vertical')
})

test('renders axis titles, dashed series, missing connect, full pie, goal bands, and event markers', () => {
  stubElementSize()
  const styledLine = renderView(
    <ChartWidget
      breakdown={null}
      widget={makeWidget('line', {
        y: ['revenue', 'rate'],
        missing: 'connect',
        xAxis: { label: 'Month' },
        yAxis: { label: 'Revenue', rightLabel: 'Rate' },
        referenceLines: [
          { value: 150, label: 'Floor' },
          { value: 120, to: 220, label: 'Target band' },
          { x: '2026-02-01', label: 'Launch' },
        ],
        columns: { rate: { axis: 'right', dashed: true } },
      })}
      result={{
        columns: [
          { name: 'month', type: 'VARCHAR', kind: 'string' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
          { name: 'rate', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { month: '2026-01-01', revenue: 100, rate: 0.2 },
          { month: '2026-02-01', revenue: null, rate: 0.4 },
          { month: '2026-03-01', revenue: 240, rate: 0.3 },
        ],
      }}
    />,
  )

  const titles = [...styledLine.container.querySelectorAll('[data-slot="chart-axis-title"]')].map(
    (node) => node.textContent,
  )
  expect(titles).toEqual(['Month', 'Revenue', 'Rate'])

  const paths = [...styledLine.container.querySelectorAll<SVGPathElement>('[data-slot="chart-line"]')]
  expect(paths[0]!.getAttribute('stroke-dasharray')).toBeNull()
  expect(paths[1]!.getAttribute('stroke-dasharray')).toBe('5 4')
  expect(styledLine.container.querySelectorAll('[data-line-isolated-dot]')).toHaveLength(0)

  const goalLabels = [...styledLine.container.querySelectorAll('[data-slot="chart-goal-label"]')].map(
    (node) => node.textContent,
  )
  expect(goalLabels).toEqual(['Target band', 'Floor', 'Launch'])
  expect(styledLine.container.querySelectorAll('[data-slot="chart-band"]').length).toBeGreaterThan(0)
  expect(styledLine.container.querySelectorAll('[data-slot="chart-event"]').length).toBeGreaterThan(0)

  const fullPie = renderView(
    <PieWidget widget={makeWidget('pie', { x: 'channel', y: 'users', donut: false })} result={PIE_RESULT} />,
  )
  expect(fullPie.container.textContent).not.toContain('Total')

  const donutPie = renderView(
    <PieWidget widget={makeWidget('pie', { x: 'channel', y: 'users' })} result={PIE_RESULT} />,
  )
  expect(donutPie.container.textContent).toContain('Total')
})
