import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { act, type ReactElement } from 'react'
import { ColorsSection } from '~/features/dashboard-editor/settings/colors-section'
import { DashboardSettings } from '~/features/dashboard-editor/settings/dashboard-settings'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import type { DashboardDef, WidgetData, WidgetDef } from '~/lib/engine'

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

function render(element: ReactElement) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(element))
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return {
    container,
    rerender: (next: ReactElement) => act(() => root.render(next)),
  }
}

function widgetData(
  id: string,
  columns: { name: string; kind: 'string' | 'number' }[],
  rows: Record<string, unknown>[],
  extra: Partial<WidgetData> = {},
): WidgetData {
  return {
    id,
    result: {
      columns: columns.map((c) => ({
        name: c.name,
        type: c.kind === 'number' ? 'DOUBLE' : 'VARCHAR',
        kind: c.kind,
      })),
      rows,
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
    ...extra,
  }
}

function swatchButton(container: HTMLElement, pickerLabel: string, colorName: string): HTMLButtonElement {
  const group = container.querySelector<HTMLElement>(`[aria-label="${pickerLabel}"]`)
  if (!group) throw new Error(`Missing swatch picker "${pickerLabel}"`)
  const button = group.querySelector<HTMLButtonElement>(`button[aria-label="${colorName}"]`)
  if (!button) throw new Error(`Missing swatch "${colorName}" inside "${pickerLabel}"`)
  return button
}

describe('ColorsSection', () => {
  test('shows per-series swatch pickers for grouped charts, reflects syncedColors, and writes columns.<value>.color', () => {
    const patches: Partial<WidgetDef>[] = []
    const widget: WidgetDef = {
      id: 'rev_by_seg',
      title: 'Revenue by segment',
      type: 'bar',
      sql: 'select month, segment, rev from deals',
      x: 'month',
      y: 'rev',
      series: 'segment',
    }
    const data = widgetData(
      'rev_by_seg',
      [
        { name: 'month', kind: 'string' },
        { name: 'segment', kind: 'string' },
        { name: 'rev', kind: 'number' },
      ],
      [
        { month: 'Jan', segment: 'Enterprise', rev: 100 },
        { month: 'Jan', segment: 'SMB', rev: 40 },
        { month: 'Feb', segment: 'Enterprise', rev: 120 },
      ],
    )
    const syncedColors = new Map<string, string>([
      ['Enterprise', 'chart-4'],
      ['SMB', 'chart-2'],
    ])

    const { container } = render(
      <ColorsSection
        widget={widget}
        data={data}
        set={(patch) => patches.push(patch)}
        syncedColors={syncedColors}
      />,
    )

    expect(swatchButton(container, 'Enterprise color', 'Color 4').getAttribute('aria-pressed')).toBe('true')
    expect(swatchButton(container, 'SMB color', 'Color 2').getAttribute('aria-pressed')).toBe('true')

    act(() => swatchButton(container, 'SMB color', 'Color 5').click())
    expect(patches).toEqual([{ columns: { SMB: { color: 'chart-5' } } }])
  })

  test('shows per-slice swatch pickers for pie widgets with per-widget override beating syncedColors', () => {
    const patches: Partial<WidgetDef>[] = []
    const widget: WidgetDef = {
      id: 'share_pie',
      title: 'Share',
      type: 'pie',
      sql: 'select segment, rev from deals',
      x: 'segment',
      y: 'rev',
      columns: { Enterprise: { label: 'Ent', color: 'chart-3' } },
    }
    const data = widgetData(
      'share_pie',
      [
        { name: 'segment', kind: 'string' },
        { name: 'rev', kind: 'number' },
      ],
      [
        { segment: 'Enterprise', rev: 100 },
        { segment: 'SMB', rev: 50 },
      ],
    )
    const syncedColors = new Map<string, string>([
      ['Enterprise', 'chart-1'],
      ['SMB', 'chart-5'],
    ])

    const { container } = render(
      <ColorsSection
        widget={widget}
        data={data}
        set={(patch) => patches.push(patch)}
        syncedColors={syncedColors}
      />,
    )

    expect(swatchButton(container, 'Ent color', 'Color 3').getAttribute('aria-pressed')).toBe('true')
    expect(swatchButton(container, 'SMB color', 'Color 5').getAttribute('aria-pressed')).toBe('true')

    act(() => swatchButton(container, 'SMB color', 'Color 2').click())
    expect(patches).toEqual([
      { columns: { Enterprise: { label: 'Ent', color: 'chart-3' }, SMB: { color: 'chart-2' } } },
    ])
  })

  test('shows per-series swatch pickers for scatter widgets with series', () => {
    const patches: Partial<WidgetDef>[] = []
    const widget: WidgetDef = {
      id: 'deal_scatter',
      title: 'Deals',
      type: 'scatter',
      sql: 'select days, amount, segment from deals',
      x: 'days',
      y: 'amount',
      series: 'segment',
    }
    const data = widgetData(
      'deal_scatter',
      [
        { name: 'days', kind: 'number' },
        { name: 'amount', kind: 'number' },
        { name: 'segment', kind: 'string' },
      ],
      [
        { days: 10, amount: 100, segment: 'Enterprise' },
        { days: 20, amount: 50, segment: 'SMB' },
      ],
    )

    const { container } = render(
      <ColorsSection widget={widget} data={data} set={(patch) => patches.push(patch)} />,
    )

    expect(swatchButton(container, 'Enterprise color', 'Color 1').getAttribute('aria-pressed')).toBe('true')
    expect(swatchButton(container, 'SMB color', 'Color 2').getAttribute('aria-pressed')).toBe('true')

    act(() => swatchButton(container, 'Enterprise color', 'Color 3').click())
    expect(patches).toEqual([{ columns: { Enterprise: { color: 'chart-3' } } }])
  })
})

describe('DashboardSettings', () => {
  test('renders Sync series colors switch under Format and toggles syncColors on the draft', () => {
    const updates: Partial<DashboardDef>[] = []
    const editor = {
      updateDashboard: (patch: Partial<DashboardDef>) => updates.push(patch),
      select: () => {},
      prefillAgent: () => {},
    } as unknown as DashboardEditor
    const base: DashboardDef = { id: 'sales', title: 'Sales', blocks: [] }

    const { container, rerender } = render(<DashboardSettings editor={editor} definition={base} />)
    const toggle = container.querySelector<HTMLElement>('[aria-label="Sync series colors"]')
    if (!toggle) throw new Error('Missing Sync series colors switch')
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    act(() => toggle.click())
    expect(updates).toEqual([{ syncColors: true }])

    rerender(<DashboardSettings editor={editor} definition={{ ...base, syncColors: true }} />)
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    act(() => toggle.click())
    expect(updates).toEqual([{ syncColors: true }, { syncColors: undefined }])
  })
})
