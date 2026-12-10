import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { parseDay, UTC, type Day } from '@etlo/calendar'
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { act, type ReactElement } from 'react'
import type { ChartOverlay } from '~/features/dashboard/widgets/chart-overlay'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import type { WidgetDef } from '~/lib/engine'

const day = (value: string): Day => parseDay(value)!

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ProjectTimezoneProvider } = await import('~/features/dashboard/filters/project-today')
const { ChartWidget } = await import('~/features/dashboard/widgets/widget-charts')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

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

function renderChart(element: ReactElement) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(<ProjectTimezoneProvider timezone={UTC}>{element}</ProjectTimezoneProvider>))
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return container
}

function makeWidget(type: WidgetDef['type']): WidgetDef {
  return { id: 'w1', title: 'Revenue', type, x: 'day', y: 'revenue', sql: '' }
}

const EXPLORE_DAYS_RESULT: Result = {
  columns: [
    { name: 'day', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { day: '2026-12-01', revenue: 100 },
    { day: '2026-12-02', revenue: 230 },
    { day: '2026-12-03', revenue: 350 },
    { day: '2026-12-04', revenue: null },
  ],
}

const PACE_OVERLAY: ChartOverlay = {
  comparison: {
    kind: 'previous',
    period: { first: day('2026-11-01'), last: day('2026-11-03') },
    fullPeriod: { first: day('2026-11-01'), last: day('2026-11-04') },
    paceTarget: 420,
    points: [
      {
        bucket: day('2026-12-01'),
        comparisonBucket: day('2026-11-01'),
        comparisonValue: 110,
        delta: -10,
        deltaPercent: -10 / 110,
        paceTail: false,
      },
      {
        bucket: day('2026-12-02'),
        comparisonBucket: day('2026-11-02'),
        comparisonValue: 200,
        delta: 30,
        deltaPercent: 0.15,
        paceTail: false,
      },
      {
        bucket: day('2026-12-03'),
        comparisonBucket: day('2026-11-03'),
        comparisonValue: 300,
        delta: 50,
        deltaPercent: 50 / 300,
        paceTail: false,
      },
      {
        bucket: day('2026-12-04'),
        comparisonBucket: day('2026-11-04'),
        comparisonValue: 420,
        delta: null,
        deltaPercent: null,
        paceTail: true,
      },
    ],
  },
  calculation: { kind: 'cumulative' },
  rawSeries: null,
  showRawBehind: true,
}

test('line and area charts render dashed comparison lines, cumulative pace fill, raw ghost behind, and open-bucket dashes', () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()

  const lineView = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('line')}
      result={EXPLORE_DAYS_RESULT}
      overlay={PACE_OVERLAY}
    />,
  )
  const compLine = lineView.querySelector<SVGPathElement>('[data-slot="chart-comparison-line"]')
  expect(compLine).not.toBeNull()
  expect(compLine?.getAttribute('stroke-dasharray')).toBeTruthy()
  expect(lineView.querySelectorAll('[data-slot="chart-pace-fill"]').length).toBeGreaterThan(0)
  const openDashed = [...lineView.querySelectorAll<SVGPathElement>('[data-slot="chart-line"]')].filter(
    (path) => path.getAttribute('stroke-dasharray') === '4 4',
  )
  expect(openDashed.length).toBeGreaterThan(0)

  const areaView = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('area')}
      result={EXPLORE_DAYS_RESULT}
      overlay={PACE_OVERLAY}
    />,
  )
  expect(areaView.querySelector('[data-slot="chart-comparison-line"]')).not.toBeNull()
  expect(areaView.querySelectorAll('[data-slot="chart-pace-fill"]').length).toBeGreaterThan(0)

  const rollingOverlay: ChartOverlay = {
    comparison: null,
    calculation: { kind: 'rolling', window: 7 },
    rawSeries: [
      { bucket: day('2026-12-01'), value: 90 },
      { bucket: day('2026-12-02'), value: 260 },
      { bucket: day('2026-12-03'), value: 310 },
      { bucket: day('2026-12-04'), value: 280 },
    ],
    showRawBehind: true,
  }
  const withRaw = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('line')}
      result={EXPLORE_DAYS_RESULT}
      overlay={rollingOverlay}
    />,
  )
  expect(withRaw.querySelector('[data-slot="chart-raw-line"]')).not.toBeNull()

  const withoutRaw = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('line')}
      result={EXPLORE_DAYS_RESULT}
      overlay={{ ...rollingOverlay, showRawBehind: false }}
    />,
  )
  expect(withoutRaw.querySelector('[data-slot="chart-raw-line"]')).toBeNull()
})

test('bar charts render paired faded comparison bars beside solid and hatched current bars', () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()

  const view = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('bar')}
      result={{
        columns: EXPLORE_DAYS_RESULT.columns,
        rows: EXPLORE_DAYS_RESULT.rows.slice(0, 3),
      }}
      overlay={{
        comparison: {
          ...PACE_OVERLAY.comparison!,
          points: PACE_OVERLAY.comparison!.points.slice(0, 3),
        },
        calculation: null,
        rawSeries: null,
        showRawBehind: true,
      }}
    />,
  )

  const comparisonBar = view.querySelector<SVGPathElement>('[data-slot="chart-comparison-bar"]')
  expect(comparisonBar).not.toBeNull()
  expect(Number(comparisonBar?.getAttribute('fill-opacity'))).toBeLessThan(1)
  const currentBars = [...view.querySelectorAll<SVGPathElement>('[data-slot="chart-bar"]')]
  expect(currentBars.length).toBe(2)
  expect(currentBars.some((path) => (path.getAttribute('fill') ?? '').startsWith('url(#'))).toBe(true)
})

test('highlightedRowIndex cross-highlights the bucket on line, area, pace-tail, and bar charts', () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()

  const lineView = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('line')}
      result={EXPLORE_DAYS_RESULT}
      overlay={PACE_OVERLAY}
      highlightedRowIndex={1}
    />,
  )
  expect(lineView.querySelector('[data-slot="chart-highlight-guide"]')).not.toBeNull()
  expect(lineView.querySelector('[data-slot="chart-highlight-dot"]')).not.toBeNull()
  expect(lineView.querySelector('[data-slot="chart-highlight-comparison-dot"]')).not.toBeNull()

  const tailView = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('area')}
      result={EXPLORE_DAYS_RESULT}
      overlay={PACE_OVERLAY}
      highlightedRowIndex={3}
    />,
  )
  expect(tailView.querySelector('[data-slot="chart-highlight-guide"]')).not.toBeNull()
  expect(tailView.querySelector('[data-slot="chart-highlight-dot"]')).toBeNull()
  expect(tailView.querySelector('[data-slot="chart-highlight-comparison-dot"]')).not.toBeNull()

  const barView = renderChart(
    <ChartWidget
      breakdown={null}
      grain="day"
      widget={makeWidget('bar')}
      result={{
        columns: EXPLORE_DAYS_RESULT.columns,
        rows: EXPLORE_DAYS_RESULT.rows.slice(0, 3),
      }}
      overlay={{
        comparison: {
          ...PACE_OVERLAY.comparison!,
          points: PACE_OVERLAY.comparison!.points.slice(0, 3),
        },
        calculation: null,
        rawSeries: null,
        showRawBehind: true,
      }}
      highlightedRowIndex={0}
    />,
  )
  expect(barView.querySelector('[data-slot="chart-hover-band"]')).not.toBeNull()
})

function firstBarGeometry(d: string): { x: number; base: number } {
  const firstSubpath = d.split('Z')[0] ?? ''
  const start = /^M(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(firstSubpath)
  const base = /L-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)$/.exec(firstSubpath)
  if (!start || !base) throw new Error(`Unexpected bar path: ${firstSubpath}`)
  return { x: Number(start[1]), base: Number(base[1]) }
}

test('stacked bar widget renders paired side-by-side comparison bars instead of stacking them', () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()

  const overlay: ChartOverlay = {
    comparison: {
      ...PACE_OVERLAY.comparison!,
      points: PACE_OVERLAY.comparison!.points.slice(0, 3),
    },
    calculation: null,
    rawSeries: null,
    showRawBehind: true,
  }
  const rows = EXPLORE_DAYS_RESULT.rows.slice(0, 3)

  for (const stacked of [true, 'percent'] as const) {
    const view = renderChart(
      <ChartWidget
        breakdown={null}
        grain="day"
        widget={{ ...makeWidget('bar'), stacked, format: 'currency' }}
        result={{ columns: EXPLORE_DAYS_RESULT.columns, rows }}
        overlay={overlay}
      />,
    )
    const comparisonBar = view.querySelector<SVGPathElement>('[data-slot="chart-comparison-bar"]')
    const currentBar = view.querySelector<SVGPathElement>('[data-slot="chart-bar"]')
    expect(comparisonBar).not.toBeNull()
    expect(currentBar).not.toBeNull()
    const cmpBar = firstBarGeometry(comparisonBar!.getAttribute('d') ?? '')
    const curBar = firstBarGeometry(currentBar!.getAttribute('d') ?? '')
    expect(curBar.x).toBeGreaterThan(cmpBar.x)
    expect(curBar.base).toBeCloseTo(cmpBar.base, 1)
    if (stacked === 'percent') {
      const yAxisText = [...view.querySelectorAll('[data-slot="chart-y-axis"]')]
        .map((el) => el.textContent)
        .join(' ')
      expect(yAxisText).not.toContain('%')
    }
  }
})

test('stacked area charts align table-hover highlight dots to cumulative stacked band tops', () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()

  const stackedResult: Result = {
    columns: [
      { name: 'day', type: 'VARCHAR', kind: 'string' },
      { name: 'category', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { day: '2026-12-01', category: 'A', revenue: 30 },
      { day: '2026-12-01', category: 'B', revenue: 10 },
      { day: '2026-12-01', category: 'C', revenue: 20 },
      { day: '2026-12-02', category: 'A', revenue: 30 },
      { day: '2026-12-02', category: 'B', revenue: 10 },
      { day: '2026-12-02', category: 'C', revenue: 20 },
    ],
  }

  for (const stacked of [true, 'percent'] as const) {
    const view = renderChart(
      <ChartWidget
        breakdown="category"
        grain="day"
        widget={{
          ...makeWidget('area'),
          series: 'category',
          stacked,
          breakdowns: [{ column: 'category', label: 'Category' }],
        }}
        result={stackedResult}
        highlightedRowIndex={1}
      />,
    )
    const dots = [...view.querySelectorAll<SVGCircleElement>('[data-slot="chart-highlight-dot"]')]
    expect(dots).toHaveLength(3)
    const [cyA, cyB, cyC] = dots.map((dot) => Number(dot.getAttribute('cy')))
    expect(cyB!).toBeLessThan(cyA!)
    expect(cyC!).toBeLessThan(cyB!)
  }
})
