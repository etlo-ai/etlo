import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { UTC } from '@etlo/calendar'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, type ReactElement } from 'react'
import type { WidgetDef } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ProjectTimezoneProvider } = await import('~/features/dashboard/filters/project-today')
const { ChartWidget } = await import('~/features/dashboard/widgets/widget-charts')
const { ScatterWidget } = await import('~/features/dashboard/widgets/scatter-widget')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function stubSize() {
  const w = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const h = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 480 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 240 })
  cleanups.push(() => {
    if (w) Object.defineProperty(HTMLElement.prototype, 'clientWidth', w)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
    if (h) Object.defineProperty(HTMLElement.prototype, 'clientHeight', h)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  })
}

function renderView(element: ReactElement) {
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

function makeWidget(type: WidgetDef['type'], overrides: Partial<WidgetDef> = {}): WidgetDef {
  return { id: 'w1', title: 'Metric', type, x: 'month', y: 'revenue', sql: '', ...overrides }
}

test('stacked area gaps, tooltip null filtering, keyboard navigation, and leaf data-slots', () => {
  stubSize()
  const container = renderView(
    <ChartWidget
      widget={makeWidget('area', { x: 'month', y: ['a', 'b'], stacked: true, missing: 'gap' })}
      result={{
        columns: [
          { name: 'month', type: 'DATE', kind: 'date' },
          { name: 'a', type: 'DOUBLE', kind: 'number' },
          { name: 'b', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { month: '2026-01-01', a: 10, b: null },
          { month: '2026-02-01', a: 15, b: 25 },
          { month: '2026-03-01', a: null, b: null },
          { month: '2026-04-01', a: 20, b: 30 },
          { month: '2026-05-01', a: 25, b: 35 },
        ],
      }}
    />,
  )
  const strokes = [...container.querySelectorAll<SVGPathElement>('path[data-slot="chart-area"][fill="none"]')]
  expect(strokes).toHaveLength(2)
  expect(strokes[0]?.getAttribute('d')?.match(/M/g)?.length).toBe(2)
  expect(container.querySelectorAll('line[data-slot="chart-grid"]').length).toBeGreaterThan(0)

  const surface = container.querySelector<HTMLElement>('[data-slot="chart-surface"]')
  expect(surface?.getAttribute('tabindex')).toBe('0')
  act(() => {
    surface?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  const tip = container.querySelector('[data-slot="chart-tooltip"]')
  expect(tip).not.toBeNull()
  expect(tip?.textContent).not.toContain('—')
  act(() => {
    surface?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    surface?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  expect(container.querySelector('[data-slot="chart-tooltip"]')).toBeNull()
  act(() => {
    surface?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(container.querySelector('[data-slot="chart-tooltip"]')).toBeNull()
})

test('ranged vertical bars, HBar date event markers, and scatter clipping with vertical x-markers', () => {
  stubSize()
  const ranged = renderView(
    <ChartWidget
      widget={makeWidget('bar', { x: 'bucket', y: 'span' })}
      result={{
        columns: [
          { name: 'bucket', type: 'VARCHAR', kind: 'string' },
          { name: 'span', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { bucket: 'Q1', span: [10, 20] },
          { bucket: 'Q2', span: [30, 40] },
        ],
      }}
    />,
  )
  expect(
    ranged.querySelector<SVGPathElement>('path[data-slot="chart-bar"]')?.getAttribute('d')?.length ?? 0,
  ).toBeGreaterThan(0)

  const hbar = renderView(
    <ChartWidget
      widget={makeWidget('bar', {
        x: 'month',
        y: 'revenue',
        orientation: 'horizontal',
        referenceLines: [{ x: '2026-02-01', label: 'Promo' }],
      })}
      result={{
        columns: [
          { name: 'month', type: 'DATE', kind: 'date' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { month: '2026-01-01', revenue: 100 },
          { month: '2026-02-01', revenue: 200 },
        ],
      }}
    />,
  )
  expect(hbar.querySelectorAll('line[data-slot="chart-event"]')).toHaveLength(1)

  const scatter = renderView(
    <ScatterWidget
      widget={makeWidget('scatter', {
        x: 'cost',
        y: 'rev',
        yAxis: { min: 0, max: 10 },
        referenceLines: [
          { x: 5, label: 'Mid' },
          { x: 500, label: 'OutOfRange' },
          { value: 6, label: 'Goal' },
        ],
      })}
      result={{
        columns: [
          { name: 'cost', type: 'DOUBLE', kind: 'number' },
          { name: 'rev', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { cost: 2, rev: 4 },
          { cost: 8, rev: 12 },
        ],
      }}
    />,
  )
  expect(scatter.querySelectorAll('clipPath').length).toBeGreaterThan(0)
  expect(scatter.querySelectorAll('line[data-slot="chart-event"]')).toHaveLength(1)
  expect(scatter.querySelectorAll('line[data-slot="chart-goal"]')).toHaveLength(1)
  expect(scatter.querySelectorAll('circle[data-slot="chart-point-dot"]')).toHaveLength(2)

  const percentHbar = renderView(
    <ChartWidget
      widget={makeWidget('bar', {
        x: 'cat',
        y: ['a', 'b'],
        orientation: 'horizontal',
        stacked: 'percent',
        yAxis: { max: 100 },
      })}
      result={{
        columns: [
          { name: 'cat', type: 'VARCHAR', kind: 'string' },
          { name: 'a', type: 'DOUBLE', kind: 'number' },
          { name: 'b', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { cat: 'Alpha', a: 30, b: 70 },
          { cat: 'Beta', a: 50, b: 50 },
        ],
      }}
    />,
  )
  const ticks = [...percentHbar.querySelectorAll('text[data-slot="chart-x-axis"]')].map((t) => t.textContent)
  expect(ticks).not.toContain('10,000%')
  expect(ticks).toContain('100%')

  const signedHbar = renderView(
    <ChartWidget
      widget={makeWidget('bar', {
        x: 'city',
        y: 'temp',
        orientation: 'horizontal',
      })}
      result={{
        columns: [
          { name: 'city', type: 'VARCHAR', kind: 'string' },
          { name: 'temp', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { city: 'Reykjavik', temp: -6 },
          { city: 'Sydney', temp: 22 },
        ],
      }}
    />,
  )
  const drawGroup = signedHbar.querySelector<SVGGElement>('.chart-hbar-draw-in')
  const zeroTick = [...signedHbar.querySelectorAll<SVGTextElement>('text[data-slot="chart-x-axis"]')].find(
    (el) => el.textContent === '0',
  )
  expect(drawGroup?.style.transformOrigin).toBe(`${Number(zeroTick?.getAttribute('x'))}px 0px`)
})

function stubAnimationClock() {
  let now = 1000
  let nextId = 1
  const callbacks = new Map<number, FrameRequestCallback>()
  const origPerfNow = performance.now.bind(performance)
  const origRaf = globalThis.requestAnimationFrame
  const origCaf = globalThis.cancelAnimationFrame
  const origMatch = window.matchMedia
  performance.now = () => now
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++
    callbacks.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => {
    callbacks.delete(id)
  }
  window.matchMedia = () =>
    ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList
  cleanups.push(() => {
    performance.now = origPerfNow
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCaf
    window.matchMedia = origMatch
  })
  return {
    advance(ms: number) {
      now += ms
      const pending = [...callbacks.values()]
      callbacks.clear()
      for (const cb of pending) cb(now)
    },
  }
}

function barVerticalBounds(pathD: string): { top: number; bottom: number }[] {
  const out: { top: number; bottom: number }[] = []
  for (const subpath of pathD.split('Z')) {
    if (!subpath.trim()) continue
    const cleaned = subpath.replace(/A[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,([^,]+),([-\d.]+)/g, 'L$1,$2')
    const ys = [...cleaned.matchAll(/[ML]([-\d.]+),([-\d.]+)/g)].map((m) => Number(m[2]))
    if (ys.length > 0) out.push({ top: Math.min(...ys), bottom: Math.max(...ys) })
  }
  return out
}

test('stacked bar morph keeps adjacent segments seamless on appearing cells and stack-order resets', () => {
  stubSize()
  const clock = stubAnimationClock()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const widget = makeWidget('bar', { x: 'month', y: 'docs', series: 'cat', stacked: true })
  const columns = [
    { name: 'month', type: 'VARCHAR', kind: 'string' as const },
    { name: 'cat', type: 'VARCHAR', kind: 'string' as const },
    { name: 'docs', type: 'DOUBLE', kind: 'number' as const },
  ]
  const renderRows = (rows: Record<string, unknown>[]) =>
    act(() =>
      root.render(
        <ProjectTimezoneProvider timezone={UTC}>
          <ChartWidget widget={widget} result={{ columns, rows }} />
        </ProjectTimezoneProvider>,
      ),
    )

  renderRows([
    { month: 'Jan', cat: 'Bills', docs: 100 },
    { month: 'Jan', cat: 'Rules', docs: 0 },
    { month: 'Feb', cat: 'Bills', docs: 60 },
    { month: 'Feb', cat: 'Rules', docs: 80 },
  ])
  renderRows([
    { month: 'Jan', cat: 'Bills', docs: 180 },
    { month: 'Jan', cat: 'Rules', docs: 90 },
    { month: 'Feb', cat: 'Bills', docs: 40 },
    { month: 'Feb', cat: 'Rules', docs: 60 },
  ])
  clock.advance(70)
  const midSameOrder = [...container.querySelectorAll<SVGPathElement>('path[data-slot="chart-bar"]')].map(
    (p) => barVerticalBounds(p.getAttribute('d') ?? ''),
  )
  expect(midSameOrder).toHaveLength(2)
  expect(Math.abs((midSameOrder[0]?.[0]?.top ?? 0) - (midSameOrder[1]?.[0]?.bottom ?? 999))).toBeLessThan(0.2)

  clock.advance(200)
  renderRows([
    { month: 'Jan', cat: 'Rules', docs: 150 },
    { month: 'Jan', cat: 'Bills', docs: 70 },
    { month: 'Feb', cat: 'Rules', docs: 140 },
    { month: 'Feb', cat: 'Bills', docs: 50 },
  ])
  clock.advance(70)
  const midReordered = [...container.querySelectorAll<SVGPathElement>('path[data-slot="chart-bar"]')].map(
    (p) => barVerticalBounds(p.getAttribute('d') ?? ''),
  )
  expect(midReordered).toHaveLength(2)
  expect(Math.abs((midReordered[0]?.[0]?.top ?? 0) - (midReordered[1]?.[0]?.bottom ?? 999))).toBeLessThan(0.2)
  expect(Math.abs((midReordered[0]?.[1]?.top ?? 0) - (midReordered[1]?.[1]?.bottom ?? 999))).toBeLessThan(0.2)
})
